import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  DesktopDeviceView,
  DesktopPairCode,
  MyPresence,
  NotificationList,
  PresenceStatus,
} from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { PresenceService } from '../presence/presence.service';
import { PushService } from '../realtime/push.service';
import type { Feed } from './desktop.module';
import { DevicesService } from './devices.service';

// Browser push is faked here: nothing leaves the test.
const sent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('web-push', () => ({
  default: { setVapidDetails: () => undefined, sendNotification: sent },
}));

describe.skipIf(!testDatabaseUrl)('Desktop companion and status', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  const users = new Map<string, string>();
  const cookies = new Map<string, string>();

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function as(name: string): Promise<string> {
    if (!cookies.has(name)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(client, ORG, users.get(name)!, config().session, {}, 'password', true),
      );
      cookies.set(name, `${SESSION_COOKIE}=${value}`);
    }
    return cookies.get(name)!;
  }

  async function send(who: string, method: string, path: string, body?: unknown) {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: await as(who),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function device(token: string | null, method: string, path: string, body?: unknown) {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

  async function pair(who: string, name = 'Test PC'): Promise<string> {
    const { code } = await ok<DesktopPairCode>(
      await send(who, 'POST', '/desktop/devices/pair-code'),
    );
    return (
      await ok<{ token: string }>(await device(null, 'POST', '/desktop/pair', { code, name }))
    ).token;
  }

  async function notify(who: string, title: string, ref: string | null = 'T-1') {
    await db.pool.query(
      `INSERT INTO notifications (organisation_id, user_id, kind, ticket_reference, title, body)
       VALUES ($1, $2, 'reply', $3, $4, 'body')`,
      [ORG, users.get(who), ref, title],
    );
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('pairs with a one-time code that works once', async () => {
    const { code } = await ok<DesktopPairCode>(
      await send('lerato', 'POST', '/desktop/devices/pair-code'),
    );
    expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const first = await device(null, 'POST', '/desktop/pair', { code, name: 'Work laptop' });
    expect(first.status).toBeLessThan(300);
    const again = await device(null, 'POST', '/desktop/pair', { code, name: 'Other' });
    expect(again.status).toBe(400);
    const list = await ok<DesktopDeviceView[]>(await send('lerato', 'GET', '/desktop/devices'));
    expect(list.map((d) => d.name)).toEqual(['Work laptop']);
    expect(await ok<DesktopDeviceView[]>(await send('anika', 'GET', '/desktop/devices'))).toEqual(
      [],
    );
    const audit = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'desktop.paired'",
    );
    expect(audit.rows[0].details).toEqual({ device: 'Work laptop' });
    expect(JSON.stringify(audit.rows)).not.toContain(code);
  });

  it('refuses a wrong, expired or malformed code and a missing or bad token', async () => {
    expect(
      (await device(null, 'POST', '/desktop/pair', { code: 'AAAAA-AAAAA', name: 'x' })).status,
    ).toBe(400);
    expect((await device(null, 'POST', '/desktop/pair', { code: 'x', name: 'x' })).status).toBe(
      400,
    );
    const { code } = await ok<DesktopPairCode>(
      await send('lerato', 'POST', '/desktop/devices/pair-code'),
    );
    await db.pool.query("UPDATE desktop_pair_codes SET expires_at = now() - interval '1 minute'");
    expect((await device(null, 'POST', '/desktop/pair', { code, name: 'late' })).status).toBe(400);
    expect((await device(null, 'GET', '/desktop/feed')).status).toBe(401);
    expect((await device(`${ORG}.${'a'.repeat(43)}`, 'GET', '/desktop/feed')).status).toBe(401);
    expect((await device('nonsense', 'GET', '/desktop/feed')).status).toBe(401);
  });

  it("hands over only the person's own new notifications, once", async () => {
    const token = await pair('anika');
    const start = await ok<Feed>(await device(token, 'GET', '/desktop/feed'));
    expect(start.items).toEqual([]);
    await notify('anika', 'For Anika', 'T-7');
    await notify('lerato', 'For Lerato');
    // The feed leaves the newest two seconds for next time, so a slow commit is not missed.
    await new Promise((r) => setTimeout(r, 2200));
    const next = await ok<Feed>(
      await device(token, 'GET', `/desktop/feed?cursor=${encodeURIComponent(start.cursor)}`),
    );
    expect(next.items.map((i) => i.title)).toEqual(['For Anika']);
    expect(next.items[0]!.url).toBe('/tickets/T-7');
    const after = await ok<Feed>(
      await device(token, 'GET', `/desktop/feed?cursor=${encodeURIComponent(next.cursor)}`),
    );
    expect(after.items).toEqual([]);
    expect((await device(token, 'GET', '/desktop/feed?cursor=drop%20table')).status).toBe(400);
    expect((await device(token, 'GET', '/desktop/feed?cursor=--------------------')).status).toBe(
      400,
    );
  });

  it('shows Online while the app checks in, Away when idle, and Offline after unpairing', async () => {
    const token = await pair('priya');
    // Setting up the pairing used her browser session; end it so only the app counts.
    await db.pool.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1', [
      users.get('priya'),
    ]);
    await ok(await device(token, 'GET', '/desktop/feed?idle=0'));
    const online = await ok<Record<string, PresenceStatus>>(
      await send('lerato', 'GET', '/presence'),
    );
    expect(online[users.get('priya')!]).toBe('online');
    await ok(await device(token, 'GET', '/desktop/feed?idle=1'));
    const away = await ok<Record<string, PresenceStatus>>(await send('lerato', 'GET', '/presence'));
    expect(away[users.get('priya')!]).toBe('away');

    expect((await device(token, 'DELETE', '/desktop/self')).status).toBe(204);
    expect((await device(token, 'GET', '/desktop/feed')).status).toBe(401);
    const gone = await ok<Record<string, PresenceStatus>>(await send('lerato', 'GET', '/presence'));
    expect(gone[users.get('priya')!]).toBe('offline');
  });

  it('lets the person unpair a computer from the web app', async () => {
    const token = await pair('johan');
    const [mine] = await ok<DesktopDeviceView[]>(await send('johan', 'GET', '/desktop/devices'));
    expect((await send('johan', 'DELETE', `/desktop/devices/${mine!.id}`)).status).toBe(204);
    expect((await device(token, 'GET', '/desktop/feed')).status).toBe(401);
    const audit = await db.pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'desktop.unpaired'",
    );
    expect(audit.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it("keeps one person from unpairing another person's computer", async () => {
    await pair('lerato', 'Second PC');
    const list = await ok<DesktopDeviceView[]>(await send('lerato', 'GET', '/desktop/devices'));
    expect((await send('anika', 'DELETE', `/desktop/devices/${list[0]!.id}`)).status).toBe(404);
  });

  it('lets whoever may lock the account see and unpair their computers', async () => {
    // The pairing limit counts across this file's tests.
    app.get(DevicesService)['perIp'].clear();
    const token = await pair('johan', 'Johan laptop');
    const path = `/admin/people/${users.get('johan')}/computers`;
    // A colleague and a team lead may not.
    expect((await send('anika', 'GET', path)).status).toBe(403);
    const list = await ok<DesktopDeviceView[]>(await send('admin', 'GET', path));
    const mine = list.find((d) => d.name === 'Johan laptop')!;
    expect((await send('anika', 'DELETE', `${path}/${mine.id}`)).status).toBe(403);
    // Not through another person's address.
    expect(
      (await send('admin', 'DELETE', `/admin/people/${users.get('sipho')}/computers/${mine.id}`))
        .status,
    ).toBe(404);
    expect((await send('lerato', 'DELETE', `${path}/${mine.id}`)).status).toBe(204);
    expect((await device(token, 'GET', '/desktop/feed')).status).toBe(401);
    const audit = await db.pool.query(
      `SELECT actor_user_id AS actor FROM audit_events
       WHERE action = 'desktop.unpaired' AND target_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
      [users.get('johan')],
    );
    expect(audit.rows[0].actor).toBe(users.get('lerato'));
  });

  it('stops working when the person is disabled', async () => {
    const token = await pair('sipho');
    expect((await device(token, 'GET', '/desktop/feed')).status).toBe(200);
    await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [users.get('sipho')]);
    expect((await device(token, 'GET', '/desktop/feed')).status).toBe(401);
    await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [users.get('sipho')]);
  });

  it('stays revoked once revoked, even after re-enabling, and one organisation cannot see another', async () => {
    const token = await pair('sipho', 'Old PC');
    await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [users.get('sipho')]);
    await db.pool.query(
      'UPDATE desktop_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [users.get('sipho')],
    );
    await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [users.get('sipho')]);
    expect((await device(token, 'GET', '/desktop/feed')).status).toBe(401);
    // Row-level security: another organisation sees none of the four new tables.
    const other = '00000000-0000-4000-8000-0000000000aa';
    for (const table of [
      'desktop_devices',
      'desktop_pair_codes',
      'user_presence',
      'presence_settings',
    ]) {
      const { rows } = await withOrganisation(db.appPool, other, (c) =>
        c.query(`SELECT count(*)::int AS n FROM ${table}`),
      );
      expect(rows[0].n, table).toBe(0);
    }
  });

  it('lets a person choose a status, and the app sets it too', async () => {
    const token = await pair('anika');
    const dnd = await ok<MyPresence>(await send('anika', 'PUT', '/presence/me', { status: 'dnd' }));
    expect(dnd).toMatchObject({ status: 'dnd', chosen: 'dnd' });
    const all = await ok<Record<string, PresenceStatus>>(await send('lerato', 'GET', '/presence'));
    expect(all[users.get('anika')!]).toBe('dnd');
    const back = await ok<MyPresence>(
      await device(token, 'PUT', '/desktop/status', { status: 'online' }),
    );
    expect(back.chosen).toBeNull();
    expect(back.status).toBe('online');
    expect((await send('anika', 'PUT', '/presence/me', { status: 'offline' })).status).toBe(400);
  });

  it('lets Away or Do not disturb last a set time, and be reset', async () => {
    const timed = await ok<MyPresence>(
      await send('anika', 'PUT', '/presence/me', { status: 'away', minutes: 30 }),
    );
    expect(timed).toMatchObject({ status: 'away', chosen: 'away' });
    expect(timed.until).not.toBeNull();
    expect(
      (await send('anika', 'PUT', '/presence/me', { status: 'lunch', minutes: 30 })).status,
    ).toBe(400);
    await db.pool.query(
      "UPDATE user_presence SET until = now() - interval '1 minute' WHERE user_id = $1",
      [users.get('anika')],
    );
    expect((await ok<MyPresence>(await send('anika', 'GET', '/presence/me'))).chosen).toBeNull();
    const back = await ok<MyPresence>(
      await send('anika', 'PUT', '/presence/me', { status: 'online' }),
    );
    expect(back.chosen).toBeNull();
  });

  it('keeps a short log of the own status changes, ten at most', async () => {
    const token = await pair('lerato', 'Log PC');
    await ok(await device(token, 'GET', '/desktop/feed?idle=0'));
    await ok(await device(token, 'GET', '/desktop/feed?idle=1'));
    await ok(await device(token, 'GET', '/desktop/feed?idle=0'));
    const log = await ok<{ at: string; text: string }[]>(
      await send('lerato', 'GET', '/presence/me/log'),
    );
    expect(log.some((e) => /active again/.test(e.text))).toBe(true);
    expect(log.some((e) => /away/.test(e.text))).toBe(true);
    for (let i = 0; i < 12; i++) {
      await ok(await send('lerato', 'PUT', '/presence/me', { status: i % 2 ? 'away' : 'online' }));
    }
    const capped = await ok<unknown[]>(await send('lerato', 'GET', '/presence/me/log'));
    expect(capped).toHaveLength(10);
    // Someone else's log is theirs alone.
    const other = await ok<{ text: string }[]>(await send('anika', 'GET', '/presence/me/log'));
    expect(other.some((e) => /Log PC|computer/.test(e.text))).toBe(false);
  });

  it('mutes the feed while on Do not disturb, without queueing it up', async () => {
    const token = await pair('lerato', 'Muted PC');
    const start = await ok<Feed>(await device(token, 'GET', '/desktop/feed'));
    await ok(await send('lerato', 'PUT', '/presence/me', { status: 'dnd' }));
    await notify('lerato', 'Quiet please');
    const muted = await ok<Feed>(
      await device(token, 'GET', `/desktop/feed?cursor=${encodeURIComponent(start.cursor)}`),
    );
    expect(muted.items).toEqual([]);
    await ok(await send('lerato', 'PUT', '/presence/me', { status: 'online' }));
    const later = await ok<Feed>(
      await device(token, 'GET', `/desktop/feed?cursor=${encodeURIComponent(muted.cursor)}`),
    );
    expect(later.items).toEqual([]);
  });

  it("allows Lunch once a day, for the organisation's Lunch time", async () => {
    await ok(await send('admin', 'PUT', '/presence/settings', { lunchMinutes: 45 }));
    const lunch = await ok<MyPresence>(
      await send('thabo', 'PUT', '/presence/me', { status: 'lunch' }),
    );
    expect(lunch.status).toBe('lunch');
    expect(lunch.lunchUsedToday).toBe(true);
    const ends = new Date(lunch.until!).getTime() - Date.now();
    expect(ends).toBeGreaterThan(44 * 60_000);
    expect(ends).toBeLessThanOrEqual(45 * 60_000);

    await ok(await send('thabo', 'PUT', '/presence/me', { status: 'online' }));
    expect((await send('thabo', 'PUT', '/presence/me', { status: 'lunch' })).status).toBe(409);

    // A new day: Lunch can be used again.
    await db.pool.query('UPDATE user_presence SET lunch_on = lunch_on - 1 WHERE user_id = $1', [
      users.get('thabo'),
    ]);
    expect((await send('thabo', 'PUT', '/presence/me', { status: 'lunch' })).status).toBe(200);
    // And it ends by itself.
    await db.pool.query(
      "UPDATE user_presence SET until = now() - interval '1 minute' WHERE user_id = $1",
      [users.get('thabo')],
    );
    expect((await ok<MyPresence>(await send('thabo', 'GET', '/presence/me'))).chosen).toBeNull();
  });

  it('gives the unread count, where each item opens, and marks only your own item read', async () => {
    const token = await pair('anika', 'Card PC');
    const start = await ok<Feed>(await device(token, 'GET', '/desktop/feed'));
    await notify('anika', 'New reply', 'T-7');
    await db.pool.query(
      `INSERT INTO notifications (organisation_id, user_id, kind, title, body)
       VALUES ($1, $2, 'reminder', 'Call back', '')`,
      [ORG, users.get('anika')],
    );
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const feed = await ok<Feed>(
      await device(token, 'GET', `/desktop/feed?cursor=${encodeURIComponent(start.cursor)}`),
    );
    expect(feed.unread).toBe(start.unread + 2);
    expect(feed.items.map((i) => i.url)).toEqual(['/tickets/T-7', '/tasks']);
    const [first] = feed.items;
    const other = await pair('johan', 'Other PC');
    const path = `/desktop/notifications/${first!.id}/read`;
    expect((await device(other, 'POST', path)).status).toBe(404);
    expect((await device(null, 'POST', path)).status).toBe(401);
    expect((await device(token, 'POST', '/desktop/notifications/nonsense/read')).status).toBe(404);
    expect((await device(token, 'POST', path)).status).toBe(204);
    const after = await ok<Feed>(await device(token, 'GET', '/desktop/feed'));
    expect(after.unread).toBe(start.unread + 1);
  });

  it('skips browser push only while a desktop app is checked in and the computer is in use', async () => {
    const keys = { publicKey: 'public', privateKey: 'private' };
    const push = new PushService(
      db.appPool,
      { ...config(), push: { ...keys, subject: 'mailto:test@example.com' } },
      app.get(PresenceService),
    );
    const who = 'zanele';
    await as(who);
    await push.subscribe(ORG, users.get(who)!, {
      endpoint: 'https://fcm.googleapis.com/test',
      p256dh: 'key',
      auth: 'secret',
    });
    const sendPush = () => push.send(ORG, users.get(who)!, { title: 't', body: 'b', url: '/' });
    await sendPush();
    expect(sent).toHaveBeenCalledTimes(1);
    const token = await pair(who, 'Desk PC');
    await ok(await device(token, 'GET', '/desktop/feed?idle=0'));
    await sendPush();
    expect(sent).toHaveBeenCalledTimes(1);
    const bell = async () =>
      (await ok<NotificationList>(await send(who, 'GET', '/notifications'))).desktopWatching;
    expect(await bell()).toBe(true);
    await ok(await device(token, 'GET', '/desktop/feed?idle=1'));
    expect(await bell()).toBe(false);
    await sendPush();
    expect(sent).toHaveBeenCalledTimes(2);
    await ok(await device(token, 'GET', '/desktop/feed?idle=0'));
    await db.pool.query("UPDATE desktop_devices SET last_seen_at = now() - interval '2 minutes'");
    await sendPush();
    expect(sent).toHaveBeenCalledTimes(3);
  });

  it('lets only a super admin change the Lunch time, within limits', async () => {
    expect((await send('thabo', 'PUT', '/presence/settings', { lunchMinutes: 30 })).status).toBe(
      403,
    );
    expect((await send('admin', 'PUT', '/presence/settings', { lunchMinutes: 1 })).status).toBe(
      400,
    );
    expect((await send('thabo', 'GET', '/presence/settings')).status).toBe(200);
  });
});
