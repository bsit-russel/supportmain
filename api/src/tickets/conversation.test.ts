import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AttachmentListItem, MessageView, TicketView } from '@supportmain/shared';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import {
  createTestDatabase,
  testDatabaseUrl,
  type TestDatabase,
  withTicketType,
} from '../db/test-helpers';
import { LocalDiskStorage } from '../files/storage';
import { cleanFileName, downloadType } from './conversation.service';

describe('file names and types', () => {
  it('keeps only a plain file name', () => {
    expect(cleanFileName('../../etc/passwd')).toBe('passwd');
    expect(cleanFileName('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
    expect(cleanFileName('bad\u0000"name".txt')).toBe('badname.txt');
    expect(cleanFileName('..')).toBe('file');
    expect(cleanFileName('')).toBe('file');
    expect(cleanFileName(`${'a'.repeat(300)}.txt`)).toHaveLength(200);
  });

  it('sends only types a browser shows safely as themselves', () => {
    expect(downloadType('image/png')).toBe('image/png');
    expect(downloadType('text/plain; charset=utf-8')).toBe('text/plain');
    expect(downloadType('text/html')).toBe('application/octet-stream');
    expect(downloadType('image/svg+xml')).toBe('application/octet-stream');
  });

  it('refuses a storage key that reaches outside its folder', () => {
    const storage = new LocalDiskStorage(tmpdir());
    expect(() => storage.open('../../etc/passwd')).toThrow('Not a valid file key');
  });
});

describe.skipIf(!testDatabaseUrl)('ticket conversation', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let filesDir: string;
  let ticket: TicketView;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      FILES_DIR: filesDir,
      MAX_ATTACHMENT_MB: '1',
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
    const form = body instanceof FormData;
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: await as(who),
        ...(body === undefined || form ? {} : { 'content-type': 'application/json' }),
      },
      body:
        body === undefined
          ? undefined
          : form
            ? body
            : JSON.stringify(await withTicketType(db.pool, method, path, body)),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

  const status = async () =>
    (await ok<TicketView>(await send('anika', 'GET', `/tickets/${ticket.reference}`))).status;

  beforeAll(async () => {
    db = await createTestDatabase();
    filesDir = await mkdtemp(join(tmpdir(), 'supportmain-files-'));
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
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
    ticket = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Laptop will not start',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
    );
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
    await rm(filesDir, { recursive: true, force: true });
  });

  it('adds an internal note, which puts a new ticket in progress', async () => {
    const note = await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
        kind: 'note',
        body: '  Checked the charger first.  ',
      }),
    );
    expect(note).toMatchObject({
      kind: 'note',
      body: 'Checked the charger first.',
      author: { type: 'agent', displayName: 'Anika van der Merwe' },
      isResolution: false,
      attachments: [],
    });
    expect(await status()).toBe('open');
  });

  it("sets Awaiting reply with the agent's public reply to a new ticket", async () => {
    const other = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Screen flickers',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
    );
    await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${other.reference}/messages`, {
        kind: 'reply',
        body: 'Please hold the power button for 30 seconds.',
      }),
    );
    const after = await ok<TicketView>(await send('anika', 'GET', `/tickets/${other.reference}`));
    // A public reply waits on the customer.
    expect(after.status).toBe('pending');
    // Another reply, or a note, leaves it awaiting a reply.
    for (const kind of ['reply', 'note']) {
      await ok<MessageView>(
        await send('anika', 'POST', `/tickets/${other.reference}/messages`, { kind, body: 'More' }),
      );
    }
    const still = await ok<TicketView>(await send('anika', 'GET', `/tickets/${other.reference}`));
    expect(still.status).toBe('pending');
    // On hold stays on hold when replied to.
    await ok(await send('anika', 'PATCH', `/tickets/${other.reference}`, { status: 'on_hold' }));
    await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${other.reference}/messages`, {
        kind: 'reply',
        body: 'Hi',
      }),
    );
    const held = await ok<TicketView>(await send('anika', 'GET', `/tickets/${other.reference}`));
    expect(held.status).toBe('on_hold');
  });

  it('stores attachments on disk and sends them back as safe downloads', async () => {
    const form = new FormData();
    form.set('kind', 'note');
    form.set('body', 'Photos attached');
    form.append('files', new Blob(['fake png'], { type: 'image/png' }), 'screen.png');
    form.append(
      'files',
      new Blob(['<script>alert(1)</script>'], { type: 'text/html' }),
      'é page.html',
    );
    const message = await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, form),
    );
    expect(message.attachments.map((a) => [a.fileName, a.sizeBytes])).toEqual([
      ['screen.png', 8],
      ['é page.html', 25],
    ]);
    const html = message.attachments[1]!;
    const res = await send('anika', 'GET', `/tickets/${ticket.reference}/attachments/${html.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''%C3%A9%20page.html",
    );
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('<script>alert(1)</script>');
    // Kept under the organisation's own folder.
    expect(await readdir(filesDir)).toEqual([ORG]);
    const { rows } = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'attachment.downloaded'",
    );
    expect(rows[0].details).toEqual({ fileName: 'é page.html' });
  });

  it('refuses files over the size limit, and empty messages', async () => {
    const form = new FormData();
    form.set('kind', 'note');
    form.append('files', new Blob([Buffer.alloc(1024 * 1024 + 1)]), 'big.bin');
    expect(
      (await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, form)).status,
    ).toBe(413);
    expect(
      (
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'reply',
          body: ' ',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'shout',
          body: 'x',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'note',
          body: 'x',
          resolution: true,
        })
      ).status,
    ).toBe(400);
  });

  it("lists a ticket's files with repeats marked, previews safe types and zips the rest", async () => {
    const mine = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Attachment panel',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
    );
    const path = `/tickets/${mine.reference}`;
    const post = async (files: [string, string, string][]) => {
      const form = new FormData();
      form.set('kind', 'note');
      form.set('body', 'files');
      for (const [name, type, content] of files) {
        form.append('files', new Blob([content], { type }), name);
      }
      return ok<MessageView>(await send('anika', 'POST', `${path}/messages`, form));
    };
    const first = await post([
      ['router.log', 'application/octet-stream', 'line one\nline two\n'],
      ['page.html', 'text/html', '<script>1</script>'],
    ]);
    await post([['copy of router.log', 'text/plain', 'line one\nline two\n']]);
    await post([['router.log', 'text/plain', 'line one\nline two\nline three\n']]);

    const list = await ok<AttachmentListItem[]>(await send('johan', 'GET', `${path}/attachments`));
    expect(list.map((f) => f.fileName).sort()).toEqual([
      'copy of router.log',
      'page.html',
      'router.log',
      'router.log',
    ]);
    const log = list.find((f) => f.fileName === 'router.log' && f.duplicateOf === null)!;
    expect(log).toMatchObject({ preview: 'text', copies: 2, messageId: first.id });
    expect(log.from.type).toBe('agent');
    const repeat = list.find((f) => f.fileName === 'copy of router.log')!;
    expect(repeat.duplicateOf).toBe(log.id);
    const newer = list.filter((f) => f.fileName === 'router.log').at(-1)!;
    expect(newer).toMatchObject({ newerVersion: true, duplicateOf: null });
    expect(list.find((f) => f.fileName === 'page.html')!.preview).toBeNull();
    expect((await ok<TicketView>(await send('johan', 'GET', path))).attachmentCount).toBe(4);

    // Text previews are served inline as plain text; HTML is never previewed.
    const shown = await send('johan', 'GET', `${path}/attachments/${log.id}/preview`);
    expect(shown.status).toBe(200);
    expect(shown.headers.get('content-type')).toContain('text/plain');
    expect(shown.headers.get('content-disposition')).toBe('inline');
    expect(shown.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await shown.text()).toBe('line one\nline two\n');
    const html = list.find((f) => f.fileName === 'page.html')!;
    expect((await send('johan', 'GET', `${path}/attachments/${html.id}/preview`)).status).toBe(400);
    // Another ticket's id can't be used through this ticket.
    expect(
      (await send('anika', 'GET', `/tickets/${ticket.reference}/attachments/${log.id}/preview`))
        .status,
    ).toBe(404);

    // The ZIP holds each distinct file once (the repeat is left out).
    const zip = await send('johan', 'GET', `${path}/attachments.zip`);
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toBe('application/zip');
    const bytes = Buffer.from(await zip.arrayBuffer());
    expect(bytes.subarray(0, 2).toString()).toBe('PK');
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(bytes.readUInt16LE(end + 10)).toBe(3);
    const { rows } = await db.pool.query(
      "SELECT action FROM audit_events WHERE action IN ('attachment.previewed', 'attachment.zipped')",
    );
    expect(rows.map((r) => r.action).sort()).toEqual(['attachment.previewed', 'attachment.zipped']);
  });

  it('fails a ZIP cleanly, without stopping the server, when a stored file has gone missing', async () => {
    const lost = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Missing file',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
    );
    const form = new FormData();
    form.set('kind', 'note');
    form.set('body', 'file');
    form.append('files', new Blob(['gone soon'], { type: 'text/plain' }), 'gone.txt');
    await ok<MessageView>(await send('anika', 'POST', `/tickets/${lost.reference}/messages`, form));
    await db.pool.query(
      "UPDATE attachments SET storage_key = 'does-not-exist/none' WHERE file_name = 'gone.txt'",
    );
    const res = await send('anika', 'GET', `/tickets/${lost.reference}/attachments.zip`).catch(
      () => null,
    );
    await res?.arrayBuffer().catch(() => undefined);
    // The server is still answering.
    expect((await send('anika', 'GET', `/tickets/${lost.reference}`)).status).toBe(200);
  });

  it('shows the conversation to other teams, but only the team can add to it', async () => {
    const path = `/tickets/${ticket.reference}`;
    expect((await send('johan', 'GET', `${path}/messages`)).status).toBe(200);
    expect(
      (await send('johan', 'POST', `${path}/messages`, { kind: 'note', body: 'x' })).status,
    ).toBe(403);
    const messages = await ok<MessageView[]>(await send('anika', 'GET', `${path}/messages`));
    const file = messages.flatMap((m) => m.attachments)[0]!;
    // Seeing the ticket includes its attachments.
    expect((await send('johan', 'GET', `${path}/attachments/${file.id}`)).status).toBe(200);
    // An attachment can't be fetched through a different ticket either.
    const other = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Other',
        requesterEmail: 'x@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
    );
    expect(
      (await send('anika', 'GET', `/tickets/${other.reference}/attachments/${file.id}`)).status,
    ).toBe(404);
  });

  it('resolves the ticket with a resolution reply, and lists everything in order', async () => {
    const reply = await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
        kind: 'reply',
        body: 'Replaced the battery; all working.',
        resolution: true,
      }),
    );
    expect(reply.isResolution).toBe(true);
    const resolved = await ok<TicketView>(
      await send('anika', 'GET', `/tickets/${ticket.reference}`),
    );
    expect(resolved.status).toBe('resolved');
    expect(resolved.closedAt).not.toBeNull();
    const messages = await ok<MessageView[]>(
      await send('anika', 'GET', `/tickets/${ticket.reference}/messages`),
    );
    expect(messages.map((m) => m.kind)).toEqual(['note', 'note', 'reply']);
  });

  it('escalates: a note, off the agent, back to the team for reassigning', async () => {
    const t = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Switch keeps rebooting',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
        assigneeUserId: users.get('anika'),
      }),
    );
    const path = `/tickets/${t.reference}/escalate`;
    // A note is required, and someone in another team can't escalate it.
    expect((await send('anika', 'POST', path, { note: '  ' })).status).toBe(400);
    expect((await send('johan', 'POST', path, { note: 'Mine?' })).status).toBe(403);

    const after = await ok<TicketView>(
      await send('anika', 'POST', path, { note: 'Needs a network engineer on site.' }),
    );
    expect(after).toMatchObject({ assignee: null, team: { name: 'Service Desk' }, status: 'open' });
    const messages = await ok<MessageView[]>(
      await send('anika', 'GET', `/tickets/${t.reference}/messages`),
    );
    expect(messages.at(-1)).toMatchObject({
      kind: 'note',
      body: 'Escalated: Needs a network engineer on site.',
    });
    const history = await ok<{ change: string; to: unknown }[]>(
      await send('lerato', 'GET', `/tickets/${t.reference}/history`),
    );
    expect(history.map((h) => h.change)).toEqual(expect.arrayContaining(['escalated', 'assignee']));

    // Once someone else has it, a plain agent can't escalate it for them...
    await ok(
      await send('sipho', 'POST', `/tickets/${t.reference}/assign`, {
        assigneeUserId: users.get('thabo'),
      }),
    );
    expect((await send('anika', 'POST', path, { note: 'Not mine' })).status).toBe(403);
    // ...but the coordinator who assigns in the team can.
    expect((await send('sipho', 'POST', path, { note: 'Thabo is on leave' })).status).toBe(201);
  });

  it('shows a ticket as unread until its newest message has been seen, per person', async () => {
    const made = await ok<TicketView>(
      await send('anika', 'POST', '/tickets', {
        subject: 'Unread check',
        requesterEmail: 'naledi@customer.co.za',
        teamNodeId: nodes.get('Service Desk'),
      }),
    );
    const unread = async (who: string) =>
      (
        await ok<{ tickets: TicketView[] }>(await send(who, 'GET', '/tickets?search=Unread+check'))
      ).tickets.find((t) => t.id === made.id)!.unread;
    const read = (who: string, messageId: string) =>
      send(who, 'POST', `/tickets/${made.reference}/read`, { messageId });
    expect(await unread('anika')).toBe(false);

    const note = await ok<MessageView>(
      await send('anika', 'POST', `/tickets/${made.reference}/messages`, {
        kind: 'note',
        body: 'First look.',
      }),
    );
    // Your own message never counts; a colleague's does.
    expect(await unread('anika')).toBe(false);
    expect(await unread('johan')).toBe(true);
    expect((await read('johan', note.id)).status).toBe(204);
    expect(await unread('johan')).toBe(false);

    await db.pool.query(
      `INSERT INTO messages (organisation_id, work_item_id, kind, author_requester_id, body)
       SELECT organisation_id, id, 'reply', requester_id, 'Still broken.'
       FROM work_items WHERE id = $1`,
      [made.id],
    );
    expect(await unread('anika')).toBe(true);
    expect(await unread('johan')).toBe(true);
    // Having seen only the older message leaves the newer one unread.
    await read('johan', note.id);
    expect(await unread('johan')).toBe(true);

    const all = await ok<MessageView[]>(
      await send('johan', 'GET', `/tickets/${made.reference}/messages`),
    );
    await read('johan', all.at(-1)!.id);
    expect(await unread('johan')).toBe(false);
    expect(await unread('anika')).toBe(true);
    expect((await read('johan', 'not-an-id')).status).toBe(400);
  });

  it('never lets the app delete conversation history', async () => {
    await withOrganisation(db.appPool, ORG, async (client) => {
      await expect(client.query('DELETE FROM messages')).rejects.toThrow(/permission denied/);
    });
  });
});
