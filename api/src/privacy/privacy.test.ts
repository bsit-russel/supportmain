import 'reflect-metadata';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { CompanyDetail, ErasurePreview, ErasureResult, TicketView } from '@supportmain/shared';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { hashPassword } from '../auth/passwords';
import { LocalDiskStorage } from '../files/storage';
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

describe.skipIf(!testDatabaseUrl)('personal data export and deletion', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let filesDir: string;
  const users = new Map<string, string>();
  const cookies = new Map<string, string>();

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      FILES_DIR: filesDir,
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function send(who: string, method: string, path: string, body?: unknown) {
    if (!cookies.has(who)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(client, ORG, users.get(who)!, config().session, {}, 'password', true),
      );
      cookies.set(who, `${SESSION_COOKIE}=${value}`);
    }
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: cookies.get(who)!,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body:
        body === undefined
          ? undefined
          : JSON.stringify(await withTicketType(db.pool, method, path, body)),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }

  async function setPassword(who: string, password: string) {
    await db.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      users.get(who),
      await hashPassword(password),
    ]);
  }

  beforeAll(async () => {
    filesDir = await mkdtemp(join(tmpdir(), 'sm-privacy-'));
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
    await rm(filesDir, { recursive: true, force: true });
  });

  /** The names and contents of a ZIP, read from its central directory. */
  function unzip(zip: Buffer): Map<string, string> {
    const out = new Map<string, string>();
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    let at = zip.readUInt32LE(end + 16);
    for (let n = zip.readUInt16LE(end + 10); n > 0; n -= 1) {
      const method = zip.readUInt16LE(at + 10);
      const size = zip.readUInt32LE(at + 20);
      const nameLength = zip.readUInt16LE(at + 28);
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      out.set(
        zip.subarray(at + 46, at + 46 + nameLength).toString(),
        (method === 8 ? inflateRawSync(data) : data).toString(),
      );
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
    return out;
  }

  const zipOf = async (path: string) => {
    const res = await send('admin', 'GET', path);
    expect(res.status).toBe(200);
    return unzip(Buffer.from(await res.arrayBuffer()));
  };

  const one = async <T>(sql: string, params: unknown[] = []) =>
    (await db.pool.query(sql, params)).rows[0] as T;

  async function contactWithTicket(company: string, email: string, name: string) {
    const { id: companyId } = await ok<{ id: string }>(
      await send('lerato', 'POST', '/customers', { name: company }),
    );
    const { id } = await ok<{ id: string }>(
      await send('lerato', 'POST', `/customers/${companyId}/contacts`, {
        email,
        displayName: name,
        phone: '082 000 0000',
      }),
    );
    const ticket = await ok<{ id: string; reference: string }>(
      await send('lerato', 'POST', '/tickets', {
        subject: `Printer for ${name}`,
        requesterEmail: email,
        requesterName: name,
        teamNodeId: (
          await one<{ id: string }>("SELECT id FROM tree_nodes WHERE name = 'Service Desk'")
        ).id,
      }),
    );
    const message = await one<{ id: string }>(
      `INSERT INTO messages (organisation_id, work_item_id, kind, author_requester_id, body, body_html)
       VALUES ($1, $2, 'reply', $3, 'My secret words', '<p>My secret words</p>') RETURNING id`,
      [ORG, ticket.id, id],
    );
    const storage = new LocalDiskStorage(filesDir);
    const file = await storage.put(ORG, Buffer.from('their file'));
    await db.pool.query(
      `INSERT INTO attachments (organisation_id, message_id, file_name, content_type, size_bytes,
                                sha256, storage_key)
       VALUES ($1, $2, $3, 'text/plain', $4, $5, $6)`,
      [ORG, message.id, `${name}.txt`, file.sizeBytes, file.sha256, file.key],
    );
    await ok(
      await send('lerato', 'POST', `/tickets/${ticket.reference}/messages`, {
        kind: 'note',
        body: `Spoke to ${name} on ${email} about it`,
      }),
    );
    return { companyId, id, ticket, fileKey: file.key };
  }

  it('is for super admins only', async () => {
    const c = await contactWithTicket('Gatekeep', 'gk@gatekeep.example', 'Gail Keeper');
    for (const who of ['lerato', 'anika']) {
      for (const path of [
        `/privacy/contacts/${c.id}/export`,
        `/privacy/contacts/${c.id}/erasure`,
        `/privacy/people/${users.get('anika')}/export`,
      ]) {
        expect((await send(who, 'GET', path)).status, `${who} ${path}`).toBe(403);
      }
      const res = await send(who, 'POST', `/privacy/contacts/${c.id}/erasure`, {});
      expect(res.status).toBe(403);
    }
  });

  it('exports what is held, without internal notes unless asked for', async () => {
    const c = await contactWithTicket('Exportco', 'eve@exportco.example', 'Eve <Export>');
    const plain = await zipOf(`/privacy/contacts/${c.id}/export`);
    expect(plain.get('files/Eve <Export>.txt')).toBe('their file');
    expect(plain.get('data.json')).toContain('My secret words');
    expect(plain.get('data.json')).not.toContain('Spoke to');
    expect(plain.get('index.html')).toContain('Eve &#60;Export&#62;');
    expect(plain.get('index.html')).not.toContain('<Export>');
    const withNotes = await zipOf(`/privacy/contacts/${c.id}/export?notes=true`);
    expect(withNotes.get('data.json')).toContain('Spoke to');

    const staff = await zipOf(`/privacy/people/${users.get('lerato')}/export?notes=true`);
    expect(staff.get('data.json')).toContain('lerato@example.com');
    expect(staff.get('data.json')).not.toMatch(/argon2|password_hash|totp/i);
    expect(staff.get('data.json')).not.toContain('My secret words');
  });

  it('asks for the password before deleting', async () => {
    const c = await contactWithTicket('Carefulco', 'cara@careful.example', 'Cara Full');
    const res = await send('admin', 'POST', `/privacy/contacts/${c.id}/erasure`, {
      password: 'not it',
    });
    expect(res.status).toBe(403);
    expect(
      await one('SELECT 1 FROM requesters WHERE id = $1 AND erased_at IS NULL', [c.id]),
    ).toBeDefined();
  });

  it('removes the person, keeps the work, and leaves others alone', async () => {
    const c = await contactWithTicket('Forgetco', 'jan@forget.example', 'Jan Forget');
    const other = await contactWithTicket('Otherco', 'xjan@forget.example', 'Jan Forgetson');
    const before = await one<{ events: number; audit: number }>(
      `SELECT (SELECT count(*)::int FROM work_item_events) AS events,
              (SELECT count(*)::int FROM audit_events) AS audit`,
    );

    const preview = await ok<ErasurePreview>(
      await send('admin', 'GET', `/privacy/contacts/${c.id}/erasure`),
    );
    expect(preview).toMatchObject({ tickets: 1, messages: 1, files: 1 });
    expect(preview.mentions.map((m) => `${m.reference} ${m.where}`).sort()).toEqual([
      `${c.ticket.reference} Internal note`,
      `${c.ticket.reference} Subject`,
    ]);

    await setPassword('admin', 'correct horse battery');
    const result = await ok<ErasureResult>(
      await send('admin', 'POST', `/privacy/contacts/${c.id}/erasure`, {
        password: 'correct horse battery',
      }),
    );
    expect(result.filesLeft).toBe(0);
    await expect(stat(join(filesDir, c.fileKey))).rejects.toThrow();
    expect((await readFile(join(filesDir, other.fileKey))).toString()).toBe('their file');

    expect(
      await one('SELECT email::text, display_name, phone FROM requesters WHERE id = $1', [c.id]),
    ).toEqual({
      email: `deleted-${c.id}@deleted.invalid`,
      display_name: 'Former contact',
      phone: null,
    });
    // Their words and file name are gone; the agent's note is left for a person to check.
    const left = await db.pool.query(
      `SELECT m.body, m.body_html, a.file_name, a.scan_status FROM messages m
       LEFT JOIN attachments a ON a.message_id = m.id WHERE m.work_item_id = $1
       ORDER BY m.created_at`,
      [c.ticket.id],
    );
    expect(left.rows[0]).toEqual({
      body: 'Removed at the person’s request.',
      body_html: null,
      file_name: 'removed',
      scan_status: 'removed',
    });
    expect(left.rows[1].body).toContain('Spoke to Jan Forget');

    // History and the audit log lose the name and address, but not one row.
    const logs = await one<{ text: string; events: number; audit: number }>(
      `SELECT (SELECT string_agg(concat(from_value, to_value), ' ') FROM work_item_events
               WHERE work_item_id = $1 AND change <> 'subject')
              || (SELECT string_agg(details::text, ' ') FROM audit_events) AS text,
              (SELECT count(*)::int FROM work_item_events) AS events,
              (SELECT count(*)::int FROM audit_events) AS audit`,
      [c.ticket.id],
    );
    expect(logs.text).not.toMatch(/(?<![a-z])jan@forget\.example/);
    expect(logs.text).not.toContain('"Jan Forget"');
    expect(logs.text).toContain('xjan@forget.example');
    expect(logs.events).toBe(before.events);
    expect(logs.audit).toBeGreaterThan(before.audit);

    const company = await ok<CompanyDetail>(
      await send('lerato', 'GET', `/customers/${c.companyId}`),
    );
    expect(company.contacts).toEqual([]);
    expect((await send('admin', 'GET', `/privacy/contacts/${c.id}/export`)).status).toBe(404);
    expect((await send('admin', 'GET', `/tickets/${c.ticket.reference}`)).status).toBe(200);
  });

  it('clears names from their subject history, and never reuses or mails the placeholder', async () => {
    const c = await contactWithTicket('Renameco', 'flo@rename.example', 'Flo Wing');
    const kept = await contactWithTicket('Keepco', 'kim@keep.example', 'Kim Keep');
    await ok(
      await send('admin', 'PATCH', `/tickets/${c.ticket.reference}`, { subject: 'Printer' }),
    );
    await db.pool.query(
      'INSERT INTO ticket_cc (organisation_id, work_item_id, email) VALUES ($1, $2, $3)',
      [ORG, kept.ticket.id, 'flo@rename.example'],
    );
    await setPassword('admin', 'correct horse battery');
    await ok(
      await send('admin', 'POST', `/privacy/contacts/${c.id}/erasure`, {
        password: 'correct horse battery',
      }),
    );
    const history = await one<{ text: string }>(
      `SELECT string_agg(concat(from_value, to_value), ' ') AS text FROM work_item_events
       WHERE work_item_id = $1`,
      [c.ticket.id],
    );
    expect(history.text).toContain('Printer for Former contact');
    expect(history.text).not.toContain('Flo Wing');
    expect(
      await one('SELECT 1 FROM ticket_cc WHERE work_item_id = $1', [kept.ticket.id]),
    ).toBeUndefined();
    const view = await ok<TicketView>(await send('admin', 'GET', `/tickets/${c.ticket.reference}`));
    expect(view.requester).toMatchObject({ displayName: 'Former contact', email: '' });
    const reuse = await send('lerato', 'POST', `/customers/${c.companyId}/contacts`, {
      email: `deleted-${c.id}@deleted.invalid`,
    });
    expect(reuse.status).toBe(400);
  });

  it('keeps the logs append-only for everything else', async () => {
    await expect(
      withOrganisation(db.appPool, ORG, (client) =>
        client.query("UPDATE audit_events SET details = '{}'"),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('cannot reach another organisation’s contact', async () => {
    const c = await contactWithTicket('Apartco', 'amy@apart.example', 'Amy Apart');
    const other = '00000000-0000-4000-8000-0000000000ff';
    await db.pool.query(
      "INSERT INTO organisations (id, name, slug) VALUES ($1, 'Elsewhere', 'elsewhere')",
      [other],
    );
    await expect(
      withOrganisation(db.appPool, other, (client) =>
        client.query('SELECT app_erase_requester($1, NULL, NULL, 0, 0)', [c.id]),
      ),
    ).rejects.toThrow(/No such contact/);
  });
});
