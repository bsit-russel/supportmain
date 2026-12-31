import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Delete,
  Get,
  Param,
  Post,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { AttachmentListItem, MessageView, TicketView, WatcherList } from '@supportmain/shared';
import type { Response } from 'express';
import { pipeline } from 'node:stream';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { timeEntry } from './time.controller';
import { TicketsService } from './tickets.service';
import { WatchersService } from './watchers.service';
import { ConversationService, MAX_FILES_PER_MESSAGE, type Upload } from './conversation.service';

/** Works for JSON and for form fields (where everything arrives as text). */
const yesNo = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((v) => v === true || v === 'true');

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const addressList = z.union([
  z.array(z.string().max(320)).max(30),
  z
    .string()
    .max(10_000)
    .transform((v, ctx) => {
      try {
        return z
          .array(z.string().max(320))
          .max(30)
          .parse(JSON.parse(v || '[]'));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Bad address list.' });
        return z.NEVER;
      }
    }),
]);

const messageBody = z.object({
  kind: z.enum(['reply', 'note']),
  body: z.string().max(60_000).default(''),
  resolution: yesNo.default(false),
  /** Time logged with the message: a JSON object in form data, or an object. */
  time: z
    .union([
      timeEntry,
      z
        .string()
        .max(4_000)
        .transform((v, ctx) => {
          const parsed = timeEntry.safeParse(safeJson(v));
          if (!parsed.success) {
            ctx.addIssue({ code: 'custom', message: 'Bad time.' });
            return z.NEVER;
          }
          return parsed.data;
        }),
    ])
    .optional(),
  /** Public replies: people to add to or take off the ticket's copied list (JSON lists in form data). */
  ccAdd: addressList.default([]),
  ccRemove: addressList.default([]),
  /** People @mentioned in an internal note: a JSON list of IDs in form data, or an array. */
  mentions: z
    .union([
      z.array(z.string().uuid()).max(20),
      z
        .string()
        .max(2_000)
        .transform((v, ctx) => {
          try {
            const list: unknown = JSON.parse(v || '[]');
            return z.array(z.string().uuid()).max(20).parse(list);
          } catch {
            ctx.addIssue({ code: 'custom', message: 'Bad mentions.' });
            return z.NEVER;
          }
        }),
    ])
    .default([]),
});

/** A ticket's conversation: public replies and internal notes, with attachments. */
@Controller('tickets/:ticket')
@UseGuards(SignedInGuard, PermissionGuard)
export class ConversationController {
  constructor(
    private readonly conversation: ConversationService,
    private readonly watchers: WatchersService,
    private readonly tickets: TicketsService,
  ) {}

  /** Who follows the ticket, and what the signed-in person may do about it. */
  @Get('watchers')
  @RequirePermission('tickets.work', 'anywhere')
  watcherList(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<WatcherList> {
    return this.watchers.list(s, access, ticket);
  }

  /** Watch the ticket yourself (no body), or add someone else with { userId }. */
  @Post('watchers')
  @RequirePermission('tickets.work', 'anywhere')
  watch(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<WatcherList> {
    const parsed = z
      .object({ userId: z.string().uuid().optional() })
      .strict()
      .safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Choose a person.');
    return this.watchers.add(s, access, ticket, parsed.data.userId);
  }

  @Delete('watchers/:userId')
  @RequirePermission('tickets.work', 'anywhere')
  unwatch(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('userId') userId: string,
  ): Promise<WatcherList> {
    if (!z.string().uuid().safeParse(userId).success) {
      throw new BadRequestException('Choose a person.');
    }
    return this.watchers.remove(s, access, ticket, userId);
  }

  @Get('messages')
  @RequirePermission('tickets.work', 'anywhere')
  list(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<MessageView[]> {
    return this.conversation.list(s, access, ticket);
  }

  /** The conversation has been shown to this person, up to the given message. */
  @Post('read')
  @HttpCode(204)
  @RequirePermission('tickets.work', 'anywhere')
  markRead(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = z
      .object({ messageId: z.uuid() })
      .strict()
      .safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Say which message was read.');
    return this.tickets.markRead(s, access, ticket, parsed.data.messageId);
  }

  /** Send as JSON, or as multipart form data with the files in "files". */
  @Post('messages')
  @RequirePermission('tickets.work', 'anywhere')
  @UseInterceptors(FilesInterceptor('files', MAX_FILES_PER_MESSAGE))
  add(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
    @UploadedFiles() files: Upload[] | undefined,
  ): Promise<MessageView> {
    const parsed = messageBody.safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Choose a reply or a note.');
    return this.conversation.add(s, access, ticket, parsed.data, files ?? []);
  }

  /** Hands the ticket back to its team with a note, for reassigning. */
  @Post('escalate')
  @RequirePermission('tickets.work', 'anywhere')
  escalate(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TicketView> {
    const parsed = z
      .object({ note: z.string() })
      .strict()
      .safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Say why it is being escalated.');
    return this.conversation.escalate(s, access, ticket, parsed.data.note);
  }

  @Get('attachments')
  @RequirePermission('tickets.work', 'anywhere')
  listAttachments(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<AttachmentListItem[]> {
    return this.conversation.listAttachments(s, access, ticket);
  }

  @Get('attachments.zip')
  @RequirePermission('tickets.work', 'anywhere')
  async zipAttachments(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Res() res: Response,
  ): Promise<void> {
    const zip = await this.conversation.zip(s, access, ticket);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(zip.name)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    pipeline(zip.stream, res, () => undefined);
  }

  /** Pictures, PDFs and .txt/.log/.conf text shown inside the desk; everything else downloads. */
  @Get('attachments/:attachmentId/preview')
  @RequirePermission('tickets.work', 'anywhere')
  async preview(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('attachmentId') attachmentId: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.conversation.preview(s, access, ticket, attachmentId);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.sizeBytes));
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // A PDF needs the browser's viewer, which a sandboxed response would stop; it can't run
    // page scripts, and nothing at all may load or run from it.
    res.setHeader(
      'Content-Security-Policy',
      file.kind === 'pdf'
        ? "default-src 'none'; style-src 'unsafe-inline'"
        : "default-src 'none'; sandbox",
    );
    res.setHeader('Cache-Control', 'private, no-store');
    pipeline(file.content, res, () => undefined);
  }

  @Get('attachments/:attachmentId')
  @RequirePermission('tickets.work', 'anywhere')
  async download(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Param('attachmentId') attachmentId: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.conversation.download(s, access, ticket, attachmentId);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.sizeBytes));
    // Always a download, never shown as a page, so a file can't run scripts on the desk.
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    pipeline(file.content, res, () => undefined);
  }
}
