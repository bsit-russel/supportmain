import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Pool } from 'pg';
import { Server, type Socket } from 'socket.io';
import type { DefaultEventsMap } from 'socket.io/dist/typed-events';
import type { RealtimePresence } from '@supportmain/shared';
import { AccessService } from '../access/access.service';
import { AuthService } from '../auth/auth.service';
import { SESSION_COOKIE, type ActiveSession } from '../auth/sessions';
import type { AppConfig } from '../config/config';
import { RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime-settings/runtime-settings';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { withOrganisation } from '../db/tenant';
import type { Access } from '../access/permissions';

/** How often sockets are checked against their session (never counts as activity). */
const SESSION_CHECK_MS = 60_000;

/** Finds a ticket the person may view: its ID, or null. Set by the tickets module. */
export type ViewChecker = (
  session: ActiveSession,
  access: Access,
  idOrReference: string,
) => Promise<string | null>;

interface Viewer {
  userId: string;
  name: string;
  replying: boolean;
}

interface SocketData {
  cookie: string;
  session: ActiveSession;
  name: string;
  /** Tickets this socket has open: ticket ID to whether the person is replying. */
  tickets: Map<string, boolean>;
  /** Tickets the page last asked to have open (an open still being checked can be cancelled). */
  wanted: Set<string>;
}

type AppSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

const orgRoom = (organisationId: string) => `org:${organisationId}`;
const userRoom = (organisationId: string, userId: string) => `user:${organisationId}:${userId}`;
const ticketRoom = (organisationId: string, ticketId: string) =>
  `ticket:${organisationId}:${ticketId}`;

/**
 * Live updates over Socket.IO. Messages carry no ticket content: they only say that
 * something changed (the page then asks the API, which checks permissions as usual), who
 * else has a ticket open, and that a notification arrived.
 *
 * Idle sign-out: a socket never counts as activity. It is signed in with the session
 * cookie, checked without refreshing the session's activity time, and closed as soon as the
 * session ends or times out, so an unattended tab can't keep a session alive.
 */
@Injectable()
export class RealtimeService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Realtime');
  private io: Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private viewCheck: ViewChecker | null = null;
  /** Ticket ID to the sockets that have it open. */
  private readonly viewers = new Map<string, Set<AppSocket>>();

  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly auth: AuthService,
    private readonly accessService: AccessService,
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RUNTIME_SETTINGS) private readonly runtime: RuntimeSettings,
  ) {}

  /** The tickets module says how to check that a person may view a ticket. */
  setViewChecker(check: ViewChecker): void {
    this.viewCheck = check;
  }

  onApplicationBootstrap(): void {
    const server = this.adapter.httpAdapter?.getHttpServer() as
      import('node:http').Server | undefined;
    if (!server) return;
    this.io = new Server(server, {
      path: '/socket.io',
      serveClient: false,
      // Only the desk's own pages may open a socket (not a sibling site such as the portal).
      allowRequest: (req, callback) => {
        const origin = req.headers.origin;
        if (!origin) return callback(null, true);
        void this.runtime.site().then(
          (site) => {
            try {
              const host = new URL(origin).hostname;
              callback(null, host === site.desk || host === this.config.hosts.desk);
            } catch {
              callback(null, false);
            }
          },
          () => callback(null, false),
        );
        return undefined;
      },
    });
    this.io.use((socket, next) => void this.signIn(socket as AppSocket, next));
    this.io.on('connection', (socket) => this.connected(socket as AppSocket));
    this.timer = setInterval(() => void this.checkSessions(), SESSION_CHECK_MS);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.io?.close();
  }

  // ----- Sending -----

  /** Tell everyone in the organisation that tickets changed, so open lists and tickets refresh. */
  ticketsChanged(organisationId: string): void {
    this.io?.to(orgRoom(organisationId)).emit('tickets:changed');
  }

  /** Tell one person a notification arrived. */
  notificationArrived(organisationId: string, userId: string): void {
    this.io?.to(userRoom(organisationId, userId)).emit('notification:new');
  }

  // ----- Connections -----

  private async signIn(socket: AppSocket, next: (error?: Error) => void): Promise<void> {
    try {
      const cookie = readCookieHeader(socket.handshake.headers.cookie, SESSION_COOKIE);
      // Background check: finding the session doesn't count as activity.
      const session = await this.auth.session(cookie, false);
      if (!cookie || !session || !session.mfaVerified) return next(new Error('not signed in'));
      const name = await withOrganisation(this.pool, session.organisationId, async (client) => {
        const { rows } = await client.query<{ display_name: string }>(
          'SELECT display_name FROM users WHERE id = $1',
          [session.userId],
        );
        return rows[0]?.display_name ?? 'Someone';
      });
      socket.data = { cookie, session, name, tickets: new Map(), wanted: new Set() };
      next();
    } catch (error) {
      this.log.warn(`Socket sign-in failed: ${String(error)}`);
      next(new Error('not signed in'));
    }
  }

  private connected(socket: AppSocket): void {
    const { session } = socket.data;
    void socket.join(orgRoom(session.organisationId));
    void socket.join(userRoom(session.organisationId, session.userId));

    // Anything the page sends is first checked against the session (not counted as activity).
    const guarded =
      <A extends unknown[]>(handler: (...args: A) => Promise<void>) =>
      (...args: A) => {
        void this.stillSignedIn(socket).then((ok) => {
          if (ok) void handler(...args).catch((e: unknown) => this.log.warn(String(e)));
        });
      };

    socket.on(
      'ticket:open',
      guarded(async (id: unknown, ack?: (viewers: RealtimePresence[]) => void) => {
        if (!isId(id)) return;
        const opened = await this.open(socket, id);
        // Nothing is said about a ticket the person can't view.
        if (typeof ack === 'function') ack(opened ? this.presence(session.organisationId, id) : []);
      }),
    );
    socket.on(
      'ticket:close',
      guarded(async (id: unknown) => {
        if (!isId(id)) return;
        socket.data.wanted.delete(id);
        if (socket.data.tickets.has(id)) this.leave(socket, id);
      }),
    );
    socket.on(
      'ticket:replying',
      guarded(async (id: unknown, replying: unknown) => {
        if (!isId(id) || !socket.data.tickets.has(id)) return;
        socket.data.tickets.set(id, replying === true);
        this.publish(session.organisationId, id);
      }),
    );
    socket.on('disconnect', () => {
      for (const id of socket.data.tickets.keys()) this.leave(socket, id);
    });
  }

  private async stillSignedIn(socket: AppSocket): Promise<boolean> {
    const session = await this.auth.session(socket.data.cookie, false).catch(() => null);
    // The person it was opened for must still be the person acting (view as changes this).
    const same =
      session?.userId === socket.data.session.userId &&
      session?.viewingAs === socket.data.session.viewingAs;
    if (session && same) return true;
    if (session) {
      socket.disconnect(true);
      return false;
    }
    socket.emit('session:ended');
    socket.disconnect(true);
    return false;
  }

  private async checkSessions(): Promise<void> {
    for (const socket of (await this.io?.fetchSockets()) ?? []) {
      // fetchSockets on a single server returns the real sockets.
      await this.stillSignedIn(socket as unknown as AppSocket);
    }
  }

  // ----- Who has a ticket open -----

  /** Opens a ticket for a socket. False when the person can't view it or has since left. */
  private async open(socket: AppSocket, id: string): Promise<boolean> {
    const { session } = socket.data;
    // Someone viewing as another person isn't really there: they don't show up as them.
    if (session.viewingAs || !this.viewCheck) return false;
    socket.data.wanted.add(id);
    const access = await this.accessService.forUser(session.organisationId, session.userId);
    if ((await this.viewCheck(session, access, id)) !== id) return false;
    // The socket may have gone, or the page closed the ticket, while this was checked.
    if (!socket.connected || !socket.data.wanted.has(id)) return false;
    if (!socket.data.tickets.has(id)) {
      socket.data.tickets.set(id, false);
      let set = this.viewers.get(id);
      if (!set) this.viewers.set(id, (set = new Set()));
      set.add(socket);
      await socket.join(ticketRoom(session.organisationId, id));
    }
    this.publish(session.organisationId, id);
    return true;
  }

  private leave(socket: AppSocket, id: string): void {
    const { session } = socket.data;
    socket.data.tickets.delete(id);
    void socket.leave(ticketRoom(session.organisationId, id));
    const set = this.viewers.get(id);
    set?.delete(socket);
    if (set && set.size === 0) this.viewers.delete(id);
    this.publish(session.organisationId, id);
  }

  /** Everyone with the ticket open, one entry per person. */
  private presence(organisationId: string, id: string): RealtimePresence[] {
    const byUser = new Map<string, Viewer>();
    for (const socket of this.viewers.get(id) ?? []) {
      if (socket.data.session.organisationId !== organisationId) continue;
      const replying = socket.data.tickets.get(id) === true;
      const existing = byUser.get(socket.data.session.userId);
      byUser.set(socket.data.session.userId, {
        userId: socket.data.session.userId,
        name: socket.data.name,
        replying: replying || existing?.replying === true,
      });
    }
    return [...byUser.values()].map((v) => ({
      userId: v.userId,
      name: v.name,
      replying: v.replying,
    }));
  }

  private publish(organisationId: string, id: string): void {
    this.io
      ?.to(ticketRoom(organisationId, id))
      .emit('ticket:presence', { ticketId: id, viewers: this.presence(organisationId, id) });
  }
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

function readCookieHeader(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return undefined;
}
