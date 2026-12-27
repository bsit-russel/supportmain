import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import type {
  MailBlockView,
  MailCheckResult,
  MailFontView,
  RecommendedFontView,
  MailSettingsView,
  ReplyFontView,
  TicketView,
  GenericDomainsView,
} from '@supportmain/shared';
import { z } from 'zod';
import { CurrentAccess, PermissionGuard, RequirePermission } from '../access/access.guard';
import type { Access } from '../access/permissions';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { sanitiseSignature } from './html';
import { FontsService, MAX_FONT_BYTES } from './fonts.service';
import { MailService } from './mail.service';

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(message);
  return parsed.data;
}

const settings = z.object({
  enabled: z.boolean(),
  mailboxAddress: z.string().trim().max(254).nullable(),
  defaultTypeId: z.string().uuid().nullable(),
  signature: z.string().max(200_000).nullable().optional(),
  closingNotes: z
    .object({
      resolved: z.string().max(20_000),
      feedbackUrl: z.string().trim().max(500),
      noResponse: z.object({
        enabled: z.boolean(),
        subject: z.string().max(200),
        body: z.string().max(200_000),
      }),
    })
    .optional(),
  replyFontId: z.string().uuid().nullable().optional(),
  autoReply: z.object({
    enabled: z.boolean(),
    subject: z.string().max(200),
    body: z.string().max(200_000),
  }),
});

const block = z.object({
  pattern: z.string().trim().min(1).max(254),
  reason: z.string().trim().max(200).nullable().optional(),
});

const customer = z.object({
  companyName: z.string().trim().min(1).max(200),
  addDomain: z.boolean(),
});

/** Email settings: super admins only (organisation settings). */
@Controller('mail')
@UseGuards(SignedInGuard, PermissionGuard)
export class MailController {
  constructor(
    private readonly mail: MailService,
    private readonly fonts: FontsService,
  ) {}

  @Get('settings')
  @RequirePermission('organisation.configure')
  get(@CurrentSession() s: ActiveSession): Promise<MailSettingsView> {
    return this.mail.getSettings(s);
  }

  @Put('settings')
  @RequirePermission('organisation.configure')
  update(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<MailSettingsView> {
    return this.mail.updateSettings(
      s,
      parse(settings, body, 'Those email settings are not valid.'),
    );
  }

  @Post('check')
  @HttpCode(200)
  @RequirePermission('organisation.configure')
  check(@CurrentSession() s: ActiveSession): Promise<MailCheckResult> {
    return this.mail.check(s);
  }

  /** Uploads a font file (multipart, field "file") for public replies. */
  @Post('fonts')
  @RequirePermission('organisation.configure')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FONT_BYTES, files: 1 } }))
  uploadFont(
    @CurrentSession() s: ActiveSession,
    @UploadedFile() file: { originalname: string; buffer: Buffer } | undefined,
    @Body() body: unknown,
  ): Promise<MailFontView> {
    const input = parse(
      z.object({
        name: z.string().max(80),
        style: z.string().max(10),
        licenceConfirmed: z.union([z.boolean(), z.enum(['true', 'false'])]),
        licenceNote: z.string().max(2000).optional(),
      }),
      body,
      'Those font details are not valid.',
    );
    return this.fonts.upload(s, file, {
      name: input.name,
      style: input.style,
      licenceConfirmed: input.licenceConfirmed === true || input.licenceConfirmed === 'true',
      licenceNote: input.licenceNote ?? null,
    });
  }

  @Get('fonts/recommended')
  @RequirePermission('organisation.configure')
  recommendedFonts(@CurrentSession() s: ActiveSession): Promise<RecommendedFontView[]> {
    return this.fonts.recommended(s);
  }

  /** Adds a font shipped with the app, with its open licence as the licence note. */
  @Post('fonts/recommended')
  @RequirePermission('organisation.configure')
  addRecommendedFont(
    @CurrentSession() s: ActiveSession,
    @Body() body: unknown,
  ): Promise<MailFontView> {
    const input = parse(
      z.object({ slug: z.string().max(40) }),
      body,
      'Choose one of the recommended fonts.',
    );
    return this.fonts.addRecommended(s, input.slug);
  }

  @Delete('fonts/:id')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  removeFont(
    @CurrentSession() s: ActiveSession,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.fonts.remove(s, id);
  }

  /** Cleans pasted or imported signature HTML, for the editor to show before it is saved. */
  @Post('signature/clean')
  @HttpCode(200)
  @RequirePermission('people.manage', 'anywhere')
  cleanSignature(@Body() body: unknown): { html: string } {
    const input = parse(
      z.object({ html: z.string().max(600_000) }),
      body,
      'That is too large to paste. Paste less, or use Source.',
    );
    try {
      return { html: sanitiseSignature(input.html) };
    } catch (error) {
      if (error instanceof RangeError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post('blocks')
  @RequirePermission('organisation.configure')
  addBlock(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<MailBlockView> {
    const input = parse(block, body, 'Enter an email address or a domain to block.');
    return this.mail.addBlock(s, input.pattern, input.reason ?? null);
  }

  @Delete('blocks/:id')
  @HttpCode(204)
  @RequirePermission('organisation.configure')
  removeBlock(
    @CurrentSession() s: ActiveSession,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.mail.removeBlock(s, id);
  }
}

/** Email-related actions on a ticket. */
@Controller('tickets')
@UseGuards(SignedInGuard, PermissionGuard)
export class MailTicketController {
  constructor(private readonly mail: MailService) {}

  /** The closing note to put in the reply box when resolving: the admin's template, filled in. */
  @Get(':ticket/closing-note')
  @RequirePermission('tickets.work', 'anywhere')
  closingNote(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<{ note: string | null }> {
    return this.mail.closingNote(s, access, ticket);
  }

  /** Blocks the sender and cancels the ticket: whoever the Visibility settings allow (coordinators and above by default) and can change the ticket. */
  @Post(':ticket/spam')
  @HttpCode(200)
  @RequirePermission('tickets.work', 'anywhere')
  spam(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
  ): Promise<TicketView> {
    return this.mail.markSpam(s, access, ticket);
  }

  /**
   * Adds an unknown sender as a contact of an existing customer (a freelancer on a webmail
   * address, for instance): whoever manages customers. Their other tickets move with them.
   */
  @Post(':ticket/customer/existing')
  @HttpCode(200)
  @RequirePermission('customers.manage', 'anywhere')
  linkCustomer(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TicketView> {
    const { companyId } = parse(
      z.object({ companyId: z.string().uuid() }),
      body,
      'Choose the customer.',
    );
    return this.mail.linkCustomer(s, access, ticket, companyId);
  }

  /** Makes a customer from an unknown sender: whoever manages customers. */
  @Post(':ticket/customer')
  @HttpCode(200)
  @RequirePermission('customers.manage', 'anywhere')
  customer(
    @CurrentSession() s: ActiveSession,
    @CurrentAccess() access: Access,
    @Param('ticket') ticket: string,
    @Body() body: unknown,
  ): Promise<TicketView> {
    return this.mail.createCustomer(
      s,
      access,
      ticket,
      parse(customer, body, 'Enter the company’s name.'),
    );
  }
}

/** The reply font, for everyone who works tickets (the reply box shows text in it). */
@Controller('mail')
@UseGuards(SignedInGuard, PermissionGuard)
export class ReplyFontController {
  constructor(private readonly fonts: FontsService) {}

  @Get('reply-font')
  @RequirePermission('tickets.work', 'anywhere')
  get(@CurrentSession() s: ActiveSession): Promise<ReplyFontView> {
    return this.fonts.replyFont(s);
  }

  /** The signature that ends this person's emails, shown read-only under the reply box. */
  @Get('reply-signature')
  @RequirePermission('tickets.work', 'anywhere')
  signature(@CurrentSession() s: ActiveSession): Promise<{ html: string }> {
    return this.fonts.replySignature(s);
  }

  @Get('fonts/:id/file')
  @RequirePermission('tickets.work', 'anywhere')
  async file(
    @CurrentSession() s: ActiveSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ): Promise<void> {
    const font = await this.fonts.file(s, id);
    res.setHeader('Content-Type', font.contentType);
    res.setHeader('Content-Length', String(font.sizeBytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    font.content.on('error', () => res.destroy());
    font.content.pipe(res);
  }
}

const genericChange = z.object({
  add: z.array(z.string().max(255)).max(50).default([]),
  remove: z.array(z.string().max(255)).max(50).default([]),
});

/**
 * The webmail domains (gmail.com and so on) that can't be given to one customer. Anyone who
 * works tickets reads the list (the Create customer box hides the domain choice for them);
 * super admins change it.
 */
@Controller('mail/generic-domains')
@UseGuards(SignedInGuard, PermissionGuard)
export class GenericDomainsController {
  constructor(private readonly mail: MailService) {}

  @Get()
  @RequirePermission('tickets.work', 'anywhere')
  list(@CurrentSession() s: ActiveSession): Promise<GenericDomainsView> {
    return this.mail.genericDomains(s);
  }

  @Put()
  @RequirePermission('organisation.configure')
  change(@CurrentSession() s: ActiveSession, @Body() body: unknown): Promise<GenericDomainsView> {
    return this.mail.changeGenericDomains(s, parse(genericChange, body, 'Enter some domains.'));
  }
}
