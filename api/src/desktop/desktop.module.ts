import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  Delete,
  ExecutionContext,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  CHOOSABLE_STATUSES,
  type DesktopDeviceView,
  type DesktopPairCode,
  type PresenceStatus,
} from '@supportmain/shared';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module';
import { CurrentSession, SignedInGuard } from '../auth/session.guard';
import type { ActiveSession } from '../auth/sessions';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import { PresenceModule } from '../presence/presence.module';
import { PresenceService } from '../presence/presence.service';
import { NotificationsService } from '../realtime/notifications.service';
import { RealtimeService } from '../realtime/realtime.service';
import { DevicesService, type DeviceIdentity } from './devices.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RequestWithDevice = Request & { device?: DeviceIdentity };

/** Lets in only a paired, not unpaired desktop app: `Authorization: Bearer <device token>`. */
@Injectable()
export class DeviceGuard implements CanActivate {
  constructor(private readonly devices: DevicesService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithDevice>();
    const device = await this.devices.authenticate(req.headers.authorization);
    if (!device) throw new UnauthorizedException('This computer is no longer paired.');
    req.device = device;
    return true;
  }
}

export interface FeedItem {
  id: string;
  title: string;
  body: string;
  /** Where it opens in the browser, relative to the server address. */
  url: string;
}

export interface Feed {
  items: FeedItem[];
  /** Pass this back as `cursor` next time. */
  cursor: string;
  status: PresenceStatus;
  chosen: 'away' | 'lunch' | 'dnd' | null;
  lunchUsedToday: boolean;
  /** The same unread count the bell shows, for the tray icon. */
  unread: number;
}

/** Where a notification opens in the browser (the same places the bell goes to). */
function openPath(kind: string, ticketReference: string | null): string {
  if (ticketReference) return `/tickets/${encodeURIComponent(ticketReference)}`;
  if (kind === 'reminder') return '/tasks';
  if (kind === 'mail') return '/settings/admin?tab=mail';
  if (kind === 'update') return '/settings/admin?tab=updates';
  if (kind === 'backup') return '/settings/admin?tab=backups';
  return '/';
}

/** What a person does in the web app: see and unpair their desktop apps, get a pairing code. */
@Controller('desktop/devices')
@UseGuards(SignedInGuard)
export class DesktopDevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Get()
  list(@CurrentSession() s: ActiveSession): Promise<DesktopDeviceView[]> {
    return this.devices.list(s);
  }

  @Post('pair-code')
  code(@CurrentSession() s: ActiveSession): Promise<DesktopPairCode> {
    return this.devices.createCode(s);
  }

  @Delete(':id')
  @HttpCode(204)
  async unpair(@CurrentSession() s: ActiveSession, @Param('id') id: string): Promise<void> {
    await this.devices.revoke(s.organisationId, s.userId, id);
  }
}

/** What the desktop app itself calls. It can reach only its own person's notifications and status. */
@Controller('desktop')
export class DesktopAppController {
  constructor(
    private readonly devices: DevicesService,
    private readonly presence: PresenceService,
    @Inject(DB_POOL) private readonly pool: Pool,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

  /** The app swaps a pairing code for its token. The only call that needs no token. */
  @Post('pair')
  pair(@Body() body: unknown, @Req() req: { ip?: string }): Promise<{ token: string }> {
    const parsed = z
      .object({ code: z.string().min(8).max(16), name: z.string().trim().min(1).max(80) })
      .strict()
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException('Type the code shown in SupportMain.');
    return this.devices.claim(parsed.data.code, parsed.data.name, req.ip);
  }

  /**
   * One call does three jobs: it is the app's "I'm here" (and whether the computer is idle),
   * it hands over notifications that arrived since `cursor`, and it says what status to show.
   * The first call (no cursor) returns nothing old, only where to start from.
   */
  @Get('feed')
  @UseGuards(DeviceGuard)
  async feed(
    @Req() req: RequestWithDevice,
    @Query('cursor') cursor?: string,
    @Query('idle') idle?: string,
  ): Promise<Feed> {
    const d = req.device!;
    await this.devices.checkIn(d, idle === '1');
    const mine = await this.presence.mine(d.organisationId, d.userId);
    const muted = mine.chosen === 'dnd';
    const result = await withOrganisation(this.pool, d.organisationId, async (client) => {
      const count = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
        [d.userId],
      );
      const unread = count.rows[0]!.n;
      const now = await client.query<{ now: string }>(`SELECT to_json(now()) #>> '{}' AS now`);
      if (!cursor) return { items: [] as FeedItem[], cursor: now.rows[0]!.now, unread };
      if (
        !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:\d{2})?)$/.test(
          cursor,
        ) ||
        Number.isNaN(Date.parse(cursor.replace(' ', 'T')))
      ) {
        throw new BadRequestException('Bad cursor.');
      }
      const { rows } = await client.query<{
        id: string;
        kind: string;
        title: string;
        body: string;
        ticket_reference: string | null;
        at: string;
        read: boolean;
      }>(
        `SELECT id, kind, title, body, ticket_reference, to_json(created_at) #>> '{}' AS at, (read_at IS NOT NULL) AS read
         FROM notifications
         WHERE user_id = $1 AND created_at > $2::timestamptz
           AND created_at < now() - interval '2 seconds'
         ORDER BY created_at, id LIMIT 20`,
        [d.userId, cursor],
      );
      return {
        // Do not disturb: the news is skipped, not queued up for later.
        items: muted
          ? []
          : rows
              .filter((r) => !r.read && Date.now() - new Date(r.at).getTime() < 10 * 60_000)
              .map((r) => ({
                id: r.id,
                title: r.title,
                body: r.body,
                url: openPath(r.kind, r.ticket_reference),
              })),
        cursor: rows.length ? rows[rows.length - 1]!.at : cursor,
        unread,
      };
    });
    return {
      ...result,
      status: mine.status,
      chosen: mine.chosen,
      lunchUsedToday: mine.lunchUsedToday,
    };
  }

  /** Opening a notification's card marks it read, as clicking it in the bell does. */
  @Post('notifications/:id/read')
  @UseGuards(DeviceGuard)
  @HttpCode(204)
  async read(@Req() req: RequestWithDevice, @Param('id') id: string): Promise<void> {
    const d = req.device!;
    if (!UUID.test(id)) throw new NotFoundException('No such notification.');
    await this.notifications.markRead(d.organisationId, d.userId, id);
    // Open tabs refetch the bell, so its count drops there too.
    this.realtime.notificationArrived(d.organisationId, d.userId);
  }

  /** The tray's status menu. */
  @Put('status')
  @UseGuards(DeviceGuard)
  async status(@Req() req: RequestWithDevice, @Body() body: unknown) {
    const parsed = z
      .object({ status: z.enum(CHOOSABLE_STATUSES) })
      .strict()
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException('Choose a status.');
    const d = req.device!;
    return this.presence.choose(d.organisationId, d.userId, parsed.data.status);
  }

  /** "Unpair this computer" from the app. */
  @Delete('self')
  @UseGuards(DeviceGuard)
  @HttpCode(204)
  async unpairSelf(@Req() req: RequestWithDevice): Promise<void> {
    const d = req.device!;
    await this.devices.revoke(d.organisationId, d.userId, d.deviceId);
  }
}

@Module({
  imports: [AuthModule, PresenceModule],
  controllers: [DesktopDevicesController, DesktopAppController],
  providers: [DevicesService, DeviceGuard],
})
export class DesktopModule {}
