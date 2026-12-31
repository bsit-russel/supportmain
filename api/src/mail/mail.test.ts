import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { MailFontView, MailSettingsView, MessageView, TicketView } from '@supportmain/shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { mailKey, NEW_TICKETS_PER_SENDER_HOUR } from './inbound';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { VIRUS_SCANNER, type ScanResult } from '../scan/scanner';
import { ScanSweepService } from '../scan/scan-sweep.service';
import { MAIL_CONNECTORS, MailThrottledError, type MailConnectorFactory } from './connector';
import { FakeMailbox } from './fake-mailbox';
import { cleanMessageId } from './parse';
import { MailService } from './mail.service';

// Test-only addresses. Nothing in the software itself contains an email address.
const MAILBOX = 'desk@mailbox.test';
const CUSTOMER = 'pat@acme.test';
const STRANGER = 'new.person@stranger.test';

describe.skipIf(!testDatabaseUrl)('email to ticket', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let filesDir: string;
  let mail: MailService;
  const box = new FakeMailbox(MAILBOX);
  /** A scanner the tests steer: clean by default. */
  const scanner = {
    enabled: true,
    result: { status: 'clean' } as ScanResult,
    scan: () => Promise.resolve(scanner.result),
  };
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
      MS_TENANT_ID: '11111111-2222-3333-4444-555555555555',
      MS_CLIENT_ID: '66666666-7777-8888-9999-000000000000',
      MS_CLIENT_SECRET: 'not-a-real-secret',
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

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }

  const settings = (over: Record<string, unknown> = {}) => ({
    enabled: true,
    mailboxAddress: MAILBOX,
    defaultTypeId: null,
    signature: '<p><b>Regards,</b><br>{{agent}}<br>Example Support Team</p>',
    autoReply: { enabled: false, subject: '', body: '' },
    ...over,
  });

  /** Reads the mailbox, as the 30-second timer would. */
  const sweep = () => mail.sweepOrganisation(ORG);
  const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
    (await db.pool.query<T>(text, params)).rows;
  const ticketOf = async (reference: string) =>
    ok<TicketView>(await send('anika', 'GET', `/tickets/${reference}`));
  const messagesOf = async (reference: string) =>
    ok<MessageView[]>(await send('anika', 'GET', `/tickets/${reference}/messages`));
  /** Delivers an email to the mailbox, reads it, and returns the newest ticket. */
  async function receive(
    from: string,
    subject: string,
    text: string,
    extra: Parameters<FakeMailbox['deliver']>[0] extends infer T ? Partial<T> : never = {},
  ) {
    const delivered = box.deliver({
      from: { address: from, name: 'Pat Customer' },
      subject,
      text,
      ...extra,
    });
    await sweep();
    return delivered;
  }
  const newestTicket = async () => {
    const rows = await sql<{ id: string }>(
      "SELECT id FROM work_items WHERE kind = 'ticket' ORDER BY created_at DESC, id LIMIT 1",
    );
    const { rows: ref } = await db.pool.query(
      `SELECT CASE WHEN r.number < 1000000000 THEN r.prefix || '-' || r.number
         ELSE lpad((r.number / 10000)::text, 6, '0') || '-' || lpad((r.number % 10000)::text, 4, '0') END AS ref
       FROM work_item_references r WHERE r.work_item_id = $1 AND r.is_current`,
      [rows[0]!.id],
    );
    return ticketOf(ref[0].ref as string);
  };
  /** Gives a ticket to Anika in the Service Desk team, so she can work it. */
  const give = async (reference: string) =>
    ok<TicketView>(
      await send('admin', 'POST', `/tickets/${reference}/assign`, {
        teamNodeId: nodes.get('Service Desk'),
        assigneeUserId: users.get('anika'),
      }),
    );
  const ticketCount = async () =>
    Number((await sql<{ n: string }>('SELECT count(*) AS n FROM tickets'))[0]!.n);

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
    const company = await db.pool.query(
      "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id",
      [ORG],
    );
    await db.pool.query(
      'INSERT INTO company_domains (organisation_id, company_id, domain) VALUES ($1, $2, $3)',
      [ORG, company.rows[0].id, 'acme.test'],
    );
    const factory: MailConnectorFactory = { forMailbox: () => box };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .overrideProvider(MAIL_CONNECTORS)
      .useValue(factory)
      .overrideProvider(VIRUS_SCANNER)
      .useValue(scanner)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    mail = app.get(MailService);
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
    await rm(filesDir, { recursive: true, force: true });
  });

  describe('settings', () => {
    it('is for super admins only, and starts switched off with no address', async () => {
      expect((await send('anika', 'GET', '/mail/settings')).status).toBe(403);
      const view = await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings'));
      expect(view).toMatchObject({
        serverConfigured: true,
        enabled: false,
        mailboxAddress: null,
        autoReply: { enabled: false },
      });
      expect(view.placeholders).toEqual(['ticket', 'customer', 'subject', 'agent']);
    });

    it('does nothing until it is configured', async () => {
      box.deliver({ from: { address: CUSTOMER, name: null }, subject: 'Too early', text: 'hi' });
      expect(await sweep()).toEqual({ imported: 0, sent: 0 });
      expect(await ticketCount()).toBe(0);
    });

    it('checks what it is given', async () => {
      const bad = (over: Record<string, unknown>) =>
        send('admin', 'PUT', '/mail/settings', settings(over));
      expect((await bad({ mailboxAddress: null })).status).toBe(400);
      expect((await bad({ mailboxAddress: 'not an address' })).status).toBe(400);
      expect((await bad({ autoReply: { enabled: true, subject: '', body: 'x' } })).status).toBe(
        400,
      );
      expect((await bad({ defaultTypeId: '00000000-0000-4000-8000-000000000000' })).status).toBe(
        400,
      );
    });

    it('saves, audits and returns the settings', async () => {
      const view = await ok<MailSettingsView>(
        await send(
          'admin',
          'PUT',
          '/mail/settings',
          settings({ mailboxAddress: ` ${MAILBOX.toUpperCase()} ` }),
        ),
      );
      expect(view).toMatchObject({ enabled: true, mailboxAddress: MAILBOX });
      expect(view.signature).toBe(
        '<p><b>Regards,</b><br />{{agent}}<br />Example Support Team</p>',
      );
      const audit = await sql(
        "SELECT details FROM audit_events WHERE action = 'mail.settings_changed'",
      );
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit[0])).not.toContain('Example Support Team');
      expect((await send('anika', 'PUT', '/mail/settings', settings())).status).toBe(403);
    });

    it('reaches the mailbox, or says why not', async () => {
      expect(await ok(await send('admin', 'POST', '/mail/check'))).toMatchObject({ ok: true });
      box.failWith = new Error('Access denied');
      expect(await ok(await send('admin', 'POST', '/mail/check'))).toMatchObject({
        ok: false,
        message: 'Access denied',
      });
      box.failWith = null;
    });
  });

  describe('a new email', () => {
    let first: TicketView;

    it('becomes a Service ticket: Medium, Service request, unassigned, matched by domain', async () => {
      // Mail that arrived before email was switched on is never turned into a ticket.
      await sweep();
      expect(await ticketCount()).toBe(0);
      await receive(CUSTOMER, 'First email', 'hi');
      first = await newestTicket();
      expect(first).toMatchObject({
        subject: 'First email',
        channel: 'email',
        kind: 'service',
        priority: 'medium',
        status: 'new',
        type: { name: 'Service request' },
        assignee: null,
        team: null,
        unknownSender: false,
        followUpOf: null,
        requester: { email: CUSTOMER, company: { name: 'Acme' } },
      });
      expect(first.tags).toEqual(['Service']);
      expect(first.sla).not.toBeNull();
      const messages = await messagesOf(first.reference);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        kind: 'reply',
        body: 'hi',
        author: { type: 'requester' },
      });
      expect(box.unread().map((m) => m.subject)).toEqual(['Too early']);
    });

    it('is only ever read once', async () => {
      const again = box.deliver({
        from: { address: CUSTOMER, name: null },
        subject: 'Twice',
        text: 'same',
        internetMessageId: '<dup@sender.test>',
      });
      await sweep();
      box.deliver({ ...again, providerId: 'another-provider-id' });
      const before = await ticketCount();
      await sweep();
      expect(await ticketCount()).toBe(before);
    });

    it('keeps only the text of HTML mail, and shortens nothing else', async () => {
      await receive(CUSTOMER, 'Rich mail', '', {
        text: null,
        html: '<p>Hello <b>team</b></p><script>alert(1)</script><img src=x onerror=boom()>',
      });
      const t = await newestTicket();
      const [m] = await messagesOf(t.reference);
      expect(m!.body).toBe('Hello team');
      // The cleaned HTML is kept for showing; scripts and event handlers are gone.
      expect(m!.bodyHtml).toContain('<b>team</b>');
      expect(m!.bodyHtml).not.toMatch(/script|onerror|alert/i);
    });

    it('keeps a small inline picture as data, cleans links, and blanks the HTML on cancel', async () => {
      const png = Buffer.from('iVBORw0KGgo=', 'base64');
      await receive(CUSTOMER, 'Logo mail', '', {
        text: null,
        html:
          '<p>See <a href="https://example.com/x" onclick="x()">link</a></p><img src="cid:logo1@x">' +
          '<img src="https://tracker.example.com/p.gif">' +
          '<div class="gmail_quote"><p>earlier secret</p></div>',
        attachments: [
          {
            name: 'logo.png',
            contentType: 'image/png',
            size: png.length,
            inline: true,
            contentId: 'logo1@x',
            load: () => Promise.resolve(png),
          },
        ],
      });
      const t = await give((await newestTicket()).reference);
      const [m] = await messagesOf(t.reference);
      expect(m!.bodyHtml).toContain('src="data:image/png;base64,');
      expect(m!.bodyHtml).toContain('href="https://example.com/x"');
      // A first email stays whole, like its text; quoted history is cut only from replies.
      expect(m!.bodyHtml).toContain('earlier secret');
      expect(m!.bodyHtml).not.toContain('onclick');
      await ok(await send('anika', 'POST', `/tickets/${t.reference}/cancel`));
      const gone = await sql(
        'SELECT 1 FROM messages WHERE work_item_id = $1 AND body_html IS NOT NULL',
        [t.id],
      );
      expect(gone).toHaveLength(0);
    });

    it('gives the signature that ends this agent’s emails, name filled in', async () => {
      await ok(await send('admin', 'PUT', '/mail/settings', settings()));
      const { html } = await ok<{ html: string }>(
        await send('anika', 'GET', '/mail/reply-signature'),
      );
      expect(html).toContain('Example Support Team');
      expect(html).not.toContain('{{agent}}');
      expect(html).toMatch(/[A-Z][a-z]+ [A-Z]<br ?\/?>/);
    });

    it('files an unknown sender in the catch-all, but still makes the ticket', async () => {
      await receive(STRANGER, 'Hello, new customer here', 'We need a quote for support.');
      const t = await newestTicket();
      expect(t).toMatchObject({
        unknownSender: true,
        requester: { email: STRANGER, company: null },
        company: null,
      });
      // Catch-all: the list can be filtered to them.
      const list = await ok<{ tickets: TicketView[] }>(
        await send('anika', 'GET', '/tickets?unknownSender=true'),
      );
      expect(list.tickets.map((x) => x.reference)).toContain(t.reference);
      expect(list.tickets.every((x) => x.unknownSender)).toBe(true);
    });

    it('lets a manager make a customer from the unknown sender', async () => {
      const t = await newestTicket();
      const body = { companyName: 'Stranger Co', addDomain: false };
      expect((await send('anika', 'POST', `/tickets/${t.reference}/customer`, body)).status).toBe(
        403,
      );
      const made = await ok<TicketView>(
        await send('admin', 'POST', `/tickets/${t.reference}/customer`, body),
      );
      expect(made).toMatchObject({
        unknownSender: false,
        requester: { company: { name: 'Stranger Co' } },
      });
      // Not twice, and not with a name that is taken.
      expect((await send('admin', 'POST', `/tickets/${t.reference}/customer`, body)).status).toBe(
        409,
      );
      expect(
        (await sql('SELECT 1 FROM audit_events WHERE action = $1', ['ticket.customer_created']))
          .length,
      ).toBe(1);
    });

    it('can give the whole domain to the customer, but never a webmail domain', async () => {
      await receive('first@bigco.test', 'Question', 'From bigco');
      const t = await newestTicket();
      await ok(
        await send('admin', 'POST', `/tickets/${t.reference}/customer`, {
          companyName: 'BigCo',
          addDomain: true,
        }),
      );
      // A colleague from the same domain now matches the company.
      await receive('second@bigco.test', 'Another', 'Also bigco');
      expect(await newestTicket()).toMatchObject({
        unknownSender: false,
        requester: { company: { name: 'BigCo' } },
      });
      await receive('someone@gmail.com', 'From webmail', 'hi');
      const web = await newestTicket();
      const res = await send('admin', 'POST', `/tickets/${web.reference}/customer`, {
        companyName: 'Gmail Co',
        addDomain: true,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/public email domain/);
      expect(await ticketOf(web.reference)).toMatchObject({ unknownSender: true });
    });
  });

  describe('a freelancer on a webmail address', () => {
    const FREE = 'freelancer@gmail.com';
    const acme = async () =>
      (await sql<{ id: string }>("SELECT id FROM companies WHERE name = 'Acme'"))[0]!.id;

    it('can be added to an existing customer, with all their tickets, and is matched from then on', async () => {
      await receive(FREE, 'First question', 'hi');
      const first = await newestTicket();
      await receive(FREE, 'Second question', 'hi again');
      const second = await newestTicket();
      expect(second.unknownSender).toBe(true);
      const link = (who: string, reference: string, companyId: string) =>
        send(who, 'POST', `/tickets/${reference}/customer/existing`, { companyId });
      expect((await link('anika', first.reference, await acme())).status).toBe(403);
      expect(
        (await link('admin', first.reference, '8d3a3a56-0000-4000-8000-000000000000')).status,
      ).toBe(404);
      const done = await ok<TicketView>(await link('admin', first.reference, await acme()));
      expect(done).toMatchObject({
        unknownSender: false,
        requester: { company: { name: 'Acme' } },
      });
      // Their other ticket moved with them, and nothing is left in the catch-all.
      expect(await ticketOf(second.reference)).toMatchObject({ unknownSender: false });
      expect((await link('admin', first.reference, await acme())).status).toBe(409);
      // Later email from the same address, in any case, is matched without a prompt.
      await receive('Freelancer@Gmail.com', 'Third question', 'still me');
      expect(await newestTicket()).toMatchObject({
        unknownSender: false,
        requester: { email: FREE, company: { name: 'Acme' } },
      });
      expect(
        await sql("SELECT 1 FROM audit_events WHERE action = 'ticket.customer_linked'"),
      ).toHaveLength(1);
    });
  });

  describe('the list of webmail domains', () => {
    const list = async () =>
      (await ok<{ domains: string[] }>(await send('anika', 'GET', '/mail/generic-domains')))
        .domains;
    const change = (body: unknown, who = 'admin') =>
      send(who, 'PUT', '/mail/generic-domains', body);

    it('starts with the built-in webmail domains and is changed by admins only', async () => {
      expect(await list()).toEqual(expect.arrayContaining(['gmail.com', 'hotmail.com']));
      expect((await change({ add: ['x.test'] }, 'anika')).status).toBe(403);
      expect((await change({ add: ['not a domain'] })).status).toBe(400);
    });

    it('refuses to give a webmail domain to a company, including one an admin added', async () => {
      const acme = (await sql<{ id: string }>("SELECT id FROM companies WHERE name = 'Acme'"))[0]!
        .id;
      const addDomain = (domain: string) =>
        send('admin', 'POST', `/customers/${acme}/domains`, { domain });
      const res = await addDomain('gmail.com');
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/webmail domain/);
      await ok(await change({ add: ['@Smallmail.test'] }));
      expect(await list()).toContain('smallmail.test');
      expect((await addDomain('smallmail.test')).status).toBe(400);
      await receive('person@smallmail.test', 'Hello', 'hi');
      const t = await newestTicket();
      const create = await send('admin', 'POST', `/tickets/${t.reference}/customer`, {
        companyName: 'Person',
        addDomain: true,
      });
      expect(create.status).toBe(400);
      // Without the domain it works: a person can be a customer by their own name.
      await ok(
        await send('admin', 'POST', `/tickets/${t.reference}/customer`, {
          companyName: 'Person',
          addDomain: false,
        }),
      );
    });

    it('lets an admin take a built-in domain off and bring it back', async () => {
      await ok(await change({ remove: ['yahoo.com', 'smallmail.test'] }));
      const now = await list();
      expect(now).not.toContain('yahoo.com');
      expect(now).not.toContain('smallmail.test');
      await ok(await change({ add: ['yahoo.com'] }));
      expect(await list()).toContain('yahoo.com');
      expect(
        await sql("SELECT 1 FROM generic_domain_overrides WHERE domain = 'yahoo.com'"),
      ).toHaveLength(0);
      expect(
        await sql("SELECT 1 FROM audit_events WHERE action = 'mail.generic_domains_changed'"),
      ).toHaveLength(3);
    });
  });

  describe('replies', () => {
    let ticket: TicketView;
    let firstMail: Awaited<ReturnType<typeof receive>>;

    beforeAll(async () => {
      firstMail = await receive(CUSTOMER, 'Printer is jammed', 'Paper stuck in tray 2.', {
        to: [{ address: MAILBOX, name: null }],
        cc: [
          { address: 'boss@acme.test', name: 'The Boss' },
          { address: MAILBOX, name: null },
        ],
      });
      ticket = await give((await newestTicket()).reference);
    });

    it('keeps the people who were copied in, on the ticket', async () => {
      expect(ticket.cc).toEqual([{ email: 'boss@acme.test', displayName: 'The Boss' }]);
    });

    it('sends the agent’s public reply to the customer and the copied people, threaded', async () => {
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'reply',
          body: 'Please open tray 2 and remove the sheet.',
        }),
      );
      expect(box.sent).toHaveLength(0); // queued, not sent yet
      expect(await sweep()).toMatchObject({ sent: 1 });
      const out = box.sent[0]!;
      expect(out.to).toEqual([CUSTOMER]);
      expect(out.cc).toEqual(['boss@acme.test']);
      expect(out.subject).toBe(`[${ticket.reference}] Printer is jammed`);
      expect(out.text).toContain('Please open tray 2 and remove the sheet.');
      expect(out.text).toContain('Anika M');
      expect(out.text).toContain('Example Support Team');
      expect(out.replyTo).toEqual({
        providerId: firstMail.providerId,
        internetMessageId: `<${cleanMessageId(firstMail.internetMessageId!)}>`,
      });
      expect(await ticketOf(ticket.reference)).toMatchObject({ status: 'pending' });
    });

    it('never emails an internal note', async () => {
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'note',
          body: 'Customer is always careless.',
        }),
      );
      await sweep();
      expect(box.sent).toHaveLength(0);
      expect(await sql("SELECT 1 FROM mail_outbox WHERE body LIKE '%careless%'")).toHaveLength(0);
    });

    it('threads the customer’s answer by the headers, trims the quote, and sets In progress', async () => {
      const sentId = (
        await sql<{ internet_message_id: string }>(
          "SELECT internet_message_id FROM mail_messages WHERE direction = 'out' ORDER BY created_at DESC LIMIT 1",
        )
      )[0]!.internet_message_id;
      await receive(
        CUSTOMER,
        'Re: something else entirely',
        'Fixed, thanks!\n\nOn Mon, 1 Jan 2026 at 10:00, Support <desk@mailbox.test> wrote:\n> Please open tray 2',
        {
          inReplyTo: `<${sentId}>`,
          references: [`<${sentId}>`],
        },
      );
      const after = await ticketOf(ticket.reference);
      expect(after.status).toBe('open');
      const messages = await messagesOf(ticket.reference);
      expect(messages.at(-1)).toMatchObject({
        body: 'Fixed, thanks!',
        author: { type: 'requester' },
      });
      // The status change is in the history, made by the system.
      const history = await ok<{ change: string; actor: unknown }[]>(
        await send('admin', 'GET', `/tickets/${ticket.reference}/history`),
      );
      expect(history.filter((h) => h.change === 'status').at(-1)).toMatchObject({ actor: null });
    });

    it('threads by the number in the subject when there are no headers', async () => {
      const before = await ticketCount();
      await receive(CUSTOMER, `Re: [${ticket.reference}] Printer is jammed`, 'One more thing.');
      expect(await ticketCount()).toBe(before);
      expect((await messagesOf(ticket.reference)).at(-1)!.body).toBe('One more thing.');
    });

    it('puts a reply to a merged ticket on the ticket it was merged into', async () => {
      await receive(CUSTOMER, 'Second printer problem', 'Another one is stuck.');
      const second = await newestTicket();
      const merged = await send('admin', 'POST', '/tickets-bulk/merge', {
        tickets: [ticket.reference, second.reference],
        keep: ticket.reference,
      });
      expect(merged.status).toBe(200);
      const before = await ticketCount();
      await receive(CUSTOMER, `Re: [${second.reference}] Second printer problem`, 'Any news?');
      expect(await ticketCount()).toBe(before);
      expect((await messagesOf(ticket.reference)).at(-1)!.body).toBe('Any news?');
    });

    it('lets a copied person answer, and adds them to the ticket', async () => {
      await receive(
        'boss@acme.test',
        `[${ticket.reference}] Printer is jammed`,
        'Boss here, urgent please.',
      );
      expect((await messagesOf(ticket.reference)).at(-1)).toMatchObject({
        body: 'Boss here, urgent please.',
        author: { type: 'requester', email: 'boss@acme.test' },
      });
    });

    it('does not let a stranger write into a ticket by typing its number', async () => {
      const before = await ticketCount();
      const count = (await messagesOf(ticket.reference)).length;
      await receive('attacker@evil.test', `[${ticket.reference}] hi`, 'Let me in.');
      expect(await ticketCount()).toBe(before + 1);
      expect(await messagesOf(ticket.reference)).toHaveLength(count);
    });

    it('does not let a stranger join a ticket by copying one of its message IDs', async () => {
      const lastId = (
        await sql<{ internet_message_id: string }>(
          "SELECT internet_message_id FROM mail_messages WHERE direction = 'out' ORDER BY created_at DESC LIMIT 1",
        )
      )[0]!.internet_message_id;
      const before = await ticketCount();
      const count = (await messagesOf(ticket.reference)).length;
      await receive('forger@evil.test', 'Re: anything', 'I am in.', {
        inReplyTo: `<${lastId}>`,
        references: [`<${lastId}>`],
      });
      expect(await ticketCount()).toBe(before + 1);
      expect(await messagesOf(ticket.reference)).toHaveLength(count);
      expect((await ticketOf(ticket.reference)).cc.map((c) => c.email)).not.toContain(
        'forger@evil.test',
      );
    });

    it('moves a ticket that is on hold back to In progress', async () => {
      await ok(await send('anika', 'PATCH', `/tickets/${ticket.reference}`, { status: 'on_hold' }));
      await receive(CUSTOMER, `[${ticket.reference}] still there?`, 'Hello?');
      expect(await ticketOf(ticket.reference)).toMatchObject({ status: 'open' });
    });

    it('tells the people who follow the ticket', async () => {
      await db.pool.query('DELETE FROM notifications');
      await receive(CUSTOMER, `[${ticket.reference}] ping`, 'Any news?');
      const rows = await sql<{ user_id: string; title: string }>(
        'SELECT user_id, title FROM notifications',
      );
      expect(rows).toEqual([
        { user_id: users.get('anika'), title: `New reply on ${ticket.reference}` },
      ]);
    });

    it('reopens the ticket when the customer writes after it was resolved', async () => {
      await ok(
        await send('anika', 'PATCH', `/tickets/${ticket.reference}`, { status: 'resolved' }),
      );
      await db.pool.query('DELETE FROM notifications');
      const before = await ticketCount();
      // The ticket is shared with the tests above, so it already has earlier stretches.
      const { id } = await ticketOf(ticket.reference);
      const runsOf = () =>
        sql<{ started_at: Date; ended_at: Date | null }>(
          `SELECT started_at, ended_at FROM ticket_sla_runs WHERE work_item_id = '${id}'
           ORDER BY started_at`,
        );
      const earlier = await runsOf();
      await receive(CUSTOMER, `Re: [${ticket.reference}] Printer is jammed`, 'It jammed again!');
      expect(await ticketCount()).toBe(before);
      const again = await ticketOf(ticket.reference);
      expect(again).toMatchObject({ status: 'reopened', closedAt: null });
      // The clock carries on: the earlier stretches stay closed and a new one starts now.
      const runs = await runsOf();
      expect(runs).toHaveLength(earlier.length + 1);
      expect(runs.slice(0, -1).every((r) => r.ended_at !== null)).toBe(true);
      expect(runs.at(-1)!.ended_at).toBeNull();
      const rows = await sql<{ user_id: string; ticket_reference: string }>(
        'SELECT user_id, ticket_reference FROM notifications',
      );
      expect(rows).toEqual([{ user_id: users.get('anika'), ticket_reference: ticket.reference }]);
      // A second message leaves it Reopened; an agent's note puts it in progress.
      await receive(CUSTOMER, `Re: [${ticket.reference}] Printer is jammed`, 'Still jammed.');
      expect(await ticketOf(ticket.reference)).toMatchObject({ status: 'reopened' });
      await ok(
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'note',
          body: 'Looking.',
        }),
      );
      expect(await ticketOf(ticket.reference)).toMatchObject({ status: 'open' });
    });

    it('returns a reopened ticket to the pool when its assignee has been switched off', async () => {
      await ok(
        await send('anika', 'PATCH', `/tickets/${ticket.reference}`, { status: 'resolved' }),
      );
      const { id } = await ticketOf(ticket.reference);
      const [before] = await sql<{ assignee_user_id: string | null }>(
        `SELECT assignee_user_id FROM work_items WHERE id = '${id}'`,
      );
      const gone = users.get('sipho')!;
      await db.pool.query('UPDATE work_items SET assignee_user_id = $2 WHERE id = $1', [id, gone]);
      await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [gone]);
      try {
        await receive(CUSTOMER, `Re: [${ticket.reference}] Printer is jammed`, 'Back again.');
        const [after] = await sql<{ status: string; assignee_user_id: string | null }>(
          `SELECT status::text AS status, assignee_user_id FROM work_items WHERE id = '${id}'`,
        );
        expect(after).toEqual({ status: 'reopened', assignee_user_id: null });
      } finally {
        await db.pool.query("UPDATE users SET status = 'active' WHERE id = $1", [gone]);
        await db.pool.query('UPDATE work_items SET assignee_user_id = $2 WHERE id = $1', [
          id,
          before!.assignee_user_id,
        ]);
      }
    });

    it('reopens a ticket closed with no response, and a public reply then sets Awaiting reply', async () => {
      await ok(
        await send('anika', 'PATCH', `/tickets/${ticket.reference}`, {
          status: 'closed_no_response',
        }),
      );
      await receive(CUSTOMER, `Re: [${ticket.reference}] Printer is jammed`, 'Sorry, I was away.');
      expect(await ticketOf(ticket.reference)).toMatchObject({ status: 'reopened' });
      await ok(
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'reply',
          body: 'No problem.',
        }),
      );
      expect(await ticketOf(ticket.reference)).toMatchObject({ status: 'pending' });
    });

    it('still makes a new, linked ticket after a ticket was cancelled', async () => {
      await receive(CUSTOMER, 'Wrong queue', 'Oops.');
      const old = await newestTicket();
      await db.pool.query(
        "UPDATE work_items SET status = 'cancelled', closed_at = now() WHERE id = $1",
        [old.id],
      );
      await receive(CUSTOMER, `Re: [${old.reference}] Wrong queue`, 'Actually I need this.');
      const follow = await newestTicket();
      expect(follow.reference).not.toBe(old.reference);
      expect(follow).toMatchObject({ status: 'new', followUpOf: { reference: old.reference } });
      expect(await ticketOf(old.reference)).toMatchObject({ status: 'cancelled' });
    });

    it('tells the team lead when the closed ticket had no assignee', async () => {
      await receive(CUSTOMER, 'Router offline', 'Please help.');
      const old = await give((await newestTicket()).reference);
      await db.pool.query(
        "UPDATE work_items SET assignee_user_id = NULL, status = 'resolved', closed_at = now() WHERE id = $1",
        [old.id],
      );
      await db.pool.query('DELETE FROM notifications');
      await receive(CUSTOMER, `Re: [${old.reference}] Router offline`, 'Offline again.');
      const rows = await sql<{ user_id: string }>('SELECT user_id FROM notifications');
      // The team lead is told (the coordinator only when the team has no lead).
      const told = rows.map((r) => r.user_id);
      expect(told).toContain(users.get('thabo'));
      expect(told).not.toContain(users.get('sipho'));
    });

    it('adds a reply to a project ticket instead of making a service ticket', async () => {
      const projectType = (await db.pool.query('SELECT id FROM ticket_types WHERE is_project'))
        .rows[0].id as string;
      const companyId = (await db.pool.query("SELECT id FROM companies WHERE name = 'Acme'"))
        .rows[0].id as string;
      const project = await ok<TicketView>(
        await send('admin', 'POST', '/tickets', {
          subject: 'Office move',
          teamNodeId: nodes.get('Service Desk'),
          typeId: projectType,
          companyId,
        }),
      );
      const before = await ticketCount();
      await receive(CUSTOMER, `Re: [${project.reference}] Office move`, 'Friday works for us.');
      expect(await ticketCount()).toBe(before);
      const messages = await messagesOf(project.reference);
      expect(messages.map((m) => m.body)).toContain('Friday works for us.');
      expect(await ticketOf(project.reference)).toMatchObject({ kind: 'project' });
    });
  });

  describe('a sender the provider could not confirm, or an outside address', () => {
    const forged = { senderVerified: false };
    let ref: string;

    beforeAll(async () => {
      await receive(CUSTOMER, 'Salary system', 'A private question.');
      ref = (await give((await newestTicket()).reference)).reference;
    });

    it('never adds a forged email to the ticket, or anyone to its Cc', async () => {
      const before = await ticketCount();
      await receive(CUSTOMER, `Re: [${ref}] Salary system`, 'Send it to me too.', {
        ...forged,
        cc: [{ address: 'attacker@evil.test', name: null }],
      });
      expect(await ticketCount()).toBe(before + 1);
      expect((await ticketOf(ref)).cc).toEqual([]);
      const made = await newestTicket();
      expect(made.cc).toEqual([]);
      const body = (await messagesOf(made.reference))[0]!.body;
      expect(body).toContain('Sender not verified');
      expect(body).toContain(`#${ref}`);
      expect(body).toContain('attacker@evil.test');
    });

    it('does not let a colleague in by guessing the number', async () => {
      const before = await ticketCount();
      await receive('nosy@acme.test', `[${ref}]`, 'Let me see.');
      expect(await ticketCount()).toBe(before + 1);
      expect((await ticketOf(ref)).cc).toEqual([]);
    });

    it('copies in whoever a confirmed customer adds, a third party included', async () => {
      await receive(CUSTOMER, `Re: [${ref}] Salary system`, 'Adding two people.', {
        cc: [
          { address: 'lead@acme.test', name: null },
          { address: 'consultant@elsewhere.test', name: null },
        ],
      });
      expect((await ticketOf(ref)).cc.map((c) => c.email).sort()).toEqual([
        'consultant@elsewhere.test',
        'lead@acme.test',
      ]);
      expect((await messagesOf(ref)).at(-1)!.body).toBe('Adding two people.');
    });

    it('sets an email aside that was already tried too often, such as one that hung the server', async () => {
      const delivered = box.deliver({ from: { address: CUSTOMER, name: null }, subject: 'Poison' });
      await db.pool.query(
        `INSERT INTO mail_import_attempts (organisation_id, internet_message_id, attempts)
         VALUES ($1, $2, 5)`,
        [ORG, mailKey(delivered)],
      );
      const before = await ticketCount();
      await sweep();
      expect(await ticketCount()).toBe(before);
      expect(box.unread().map((m) => m.subject)).not.toContain('Poison');
      expect(await sql('SELECT 1 FROM mail_import_attempts')).toEqual([]);
    });
  });

  describe('floods of mail', () => {
    const count = async (from: string) =>
      (
        await sql<{ n: number }>(
          `SELECT count(*)::int AS n FROM work_items w JOIN requesters r ON r.id = w.requester_id
           WHERE r.email = $1`,
          [from],
        )
      )[0]!.n;

    it('reads past any number of emails that share one time', async () => {
      const receivedAt = new Date(Date.now() + 1000);
      const senders = Array.from({ length: 60 }, (_, i) => `burst${i}@flood.test`);
      for (const [i, from] of senders.entries()) {
        box.deliver({ from: { address: from, name: null }, subject: `Burst ${i}`, receivedAt });
      }
      await sweep();
      await sweep();
      const rows = await sql<{ n: number }>(
        "SELECT count(*)::int AS n FROM work_items WHERE subject LIKE 'Burst %'",
      );
      expect(rows[0]!.n).toBe(60);
    });

    it('stops opening tickets for one sender at the hourly limit, and reads their mail', async () => {
      const from = 'loop@flood.test';
      for (let i = 0; i < NEW_TICKETS_PER_SENDER_HOUR + 2; i++) {
        box.deliver({ from: { address: from, name: null }, subject: `Loop ${i}` });
      }
      await sweep();
      expect(await count(from)).toBe(NEW_TICKETS_PER_SENDER_HOUR);
      expect(box.unread().filter((m) => m.from.address === from)).toEqual([]);
      const aside = await sql(
        "SELECT 1 FROM mail_messages WHERE ignored_reason = 'ticket_limit' AND from_address = $1",
        [from],
      );
      expect(aside).toHaveLength(2);
      // Someone else still gets a ticket.
      await receive('other@flood.test', 'Still working', 'Hello.');
      expect(await count('other@flood.test')).toBe(1);
    });
  });

  describe('Cc on a public reply', () => {
    let ref: string;
    const reply = (extra: Record<string, unknown>, kind = 'reply') =>
      send('anika', 'POST', `/tickets/${ref}/messages`, { kind, body: 'Done.', ...extra });

    beforeAll(async () => {
      await receive(CUSTOMER, 'Cc test', 'Hello there.');
      ref = (await give((await newestTicket()).reference)).reference;
    });

    it('sends to Cc and keeps Cc on the ticket for later replies', async () => {
      box.sent.length = 0;
      await ok<MessageView>(await reply({ ccAdd: ['Lead@Acme.test'] }));
      await sweep();
      expect(box.sent[0]).toMatchObject({
        to: [CUSTOMER],
        cc: ['lead@acme.test'],
      });
      expect((await ticketOf(ref)).cc.map((c) => c.email)).toEqual(['lead@acme.test']);
      // The next reply keeps the Cc.
      box.sent.length = 0;
      await ok(await reply({}));
      await sweep();
      expect(box.sent[0]).toMatchObject({ cc: ['lead@acme.test'] });
      const history = await ok<{ change: string; from: unknown; to: unknown }[]>(
        await send('admin', 'GET', `/tickets/${ref}/history`),
      );
      expect(history.find((h) => h.change === 'cc')).toMatchObject({
        from: 0,
        to: 1,
      });
    });

    it('removes someone from Cc when the list leaves them out', async () => {
      await ok(await reply({ ccRemove: ['LEAD@acme.test'] }));
      expect((await ticketOf(ref)).cc).toEqual([]);
    });

    it('rejects bad, repeated or forbidden addresses and saves nothing', async () => {
      for (const extra of [
        { ccAdd: ['not an address'] },
        { ccAdd: ['a@acme.test', 'A@acme.test'] },
        { ccAdd: [CUSTOMER] },
        { ccAdd: [MAILBOX] },
        { ccAdd: Array.from({ length: 11 }, (_, i) => `p${i}@acme.test`) },
      ]) {
        expect((await reply(extra)).status).toBe(400);
      }
      expect((await ticketOf(ref)).cc).toEqual([]);
    });

    it('keeps people other sources copied in when an agent changes Cc', async () => {
      await ok(await reply({ ccAdd: ['first@acme.test'] }));
      // Someone else (an email, say) copies a person in while the agent is still drafting.
      await sql(
        `INSERT INTO ticket_cc (organisation_id, work_item_id, email)
         SELECT organisation_id, work_item_id, 'second@acme.test' FROM ticket_cc WHERE work_item_id = $1 LIMIT 1`,
        [(await ticketOf(ref)).id],
      );
      await ok(await reply({ ccAdd: ['third@acme.test'], ccRemove: ['first@acme.test'] }));
      expect((await ticketOf(ref)).cc.map((c) => c.email).sort()).toEqual([
        'second@acme.test',
        'third@acme.test',
      ]);
      await ok(await reply({ ccRemove: ['second@acme.test', 'third@acme.test'] }));
    });

    it('keeps no copy addresses in the history, which can never be erased', async () => {
      const t = await ticketOf(ref);
      expect(
        await sql(
          `SELECT 1 FROM work_item_events WHERE work_item_id = $1
             AND (from_value::text LIKE '%@%' OR to_value::text LIKE '%@%')`,
          [t.id],
        ),
      ).toHaveLength(0);
    });

    it('does not allow Cc on an internal note', async () => {
      expect((await reply({ ccAdd: ['a@acme.test'] }, 'note')).status).toBe(400);
    });
  });

  describe('mail that should not make tickets', () => {
    const cases: [string, Partial<Parameters<FakeMailbox['deliver']>[0]>][] = [
      ['an out-of-office answer', { headers: { 'auto-submitted': 'auto-replied' } }],
      ['bulk mail', { headers: { precedence: 'bulk' } }],
      [
        'a delivery failure',
        { from: { address: 'mailer-daemon@mx.test', name: null }, subject: 'Undeliverable: Hi' },
      ],
      ['mail from our own mailbox', { from: { address: MAILBOX, name: null } }],
    ];
    for (const [name, over] of cases) {
      it(`ignores ${name}`, async () => {
        const before = await ticketCount();
        await receive('someone@acme.test', 'Not a human', 'beep', over);
        expect(await ticketCount()).toBe(before);
        expect(await sql("SELECT 1 FROM mail_messages WHERE kind = 'ignored'")).not.toHaveLength(0);
      });
    }

    it('ignores a blocked address and a blocked domain, and can be unblocked', async () => {
      const addr = await ok<{ id: string; pattern: string }>(
        await send('admin', 'POST', '/mail/blocks', {
          pattern: 'Spammer@Junk.TEST',
          reason: 'spam',
        }),
      );
      const dom = await ok<{ id: string }>(
        await send('admin', 'POST', '/mail/blocks', { pattern: '@bad.test' }),
      );
      expect(addr.pattern).toBe('spammer@junk.test');
      expect((await send('admin', 'POST', '/mail/blocks', { pattern: 'nonsense' })).status).toBe(
        400,
      );
      expect((await send('anika', 'POST', '/mail/blocks', { pattern: 'x@y.test' })).status).toBe(
        403,
      );
      const before = await ticketCount();
      await receive('spammer@junk.test', 'Buy now', 'cheap');
      await receive('anyone@bad.test', 'Buy now', 'cheap');
      expect(await ticketCount()).toBe(before);
      await ok(await send('admin', 'DELETE', `/mail/blocks/${dom.id}`));
      await receive('anyone@bad.test', 'Hello', 'ok now');
      expect(await ticketCount()).toBe(before + 1);
    });

    it('marks spam only for email tickets, and leaves known customers to admins', async () => {
      const agentTicket = await ok<TicketView>(
        await send('admin', 'POST', '/tickets', {
          subject: 'Logged by phone',
          requesterEmail: 'caller@acme.test',
          teamNodeId: nodes.get('Service Desk'),
          typeId: (
            await sql<{ id: string }>("SELECT id FROM ticket_types WHERE name = 'Question'")
          )[0]!.id,
        }),
      );
      expect((await send('admin', 'POST', `/tickets/${agentTicket.reference}/spam`)).status).toBe(
        400,
      );
      await receive('known@acme.test', 'Looks like spam', 'but is a known customer');
      const known = await give((await newestTicket()).reference);
      expect((await send('anika', 'POST', `/tickets/${known.reference}/spam`)).status).toBe(403);
    });

    it('leaves marking spam to coordinators and above, until an admin changes it', async () => {
      await receive('who@stranger.test', 'Hello', 'hi');
      const t = await give((await newestTicket()).reference);
      const spam = (who: string) => send(who, 'POST', `/tickets/${t.reference}/spam`);
      // Team members and team leads may not, whatever else they can do on the ticket.
      expect((await spam('anika')).status).toBe(403);
      expect((await spam('thabo')).status).toBe(403);
      const summary = async (who: string) =>
        (await ok<{ markSpam: boolean }>(await send(who, 'GET', '/access/me'))).markSpam;
      expect(await summary('anika')).toBe(false);
      expect(await summary('sipho')).toBe(true);
      // An admin can allow team leads (and the setting is audited).
      const groups = ['c_level', 'executive', 'lead', 'coordinator', 'team_lead'];
      const saved = await ok<{ spamGroups: string[] }>(
        await send('admin', 'PUT', '/admin/visibility/spam', { groups }),
      );
      expect([...saved.spamGroups].sort()).toEqual([...groups].sort());
      expect(await summary('thabo')).toBe(true);
      expect((await send('anika', 'PUT', '/admin/visibility/spam', { groups: [] })).status).toBe(
        403,
      );
      expect(
        (await send('admin', 'PUT', '/admin/visibility/spam', { groups: ['global_admin'] })).status,
      ).toBe(400);
      await ok(
        await send('admin', 'PUT', '/admin/visibility/spam', { groups: groups.slice(0, 4) }),
      );
      expect((await spam('thabo')).status).toBe(403);
      // A coordinator may.
      expect((await spam('sipho')).status).toBe(200);
    });

    it('marks a ticket as spam: blocks the sender and cancels it', async () => {
      await receive('scam@fraud.test', 'You won', 'click here');
      const t = await newestTicket();
      const done = await ok<TicketView>(
        await send('admin', 'POST', `/tickets/${t.reference}/spam`),
      );
      expect(done.status).toBe('cancelled');
      const before = await ticketCount();
      await receive('scam@fraud.test', 'You won again', 'click here');
      expect(await ticketCount()).toBe(before);
      expect(
        await sql("SELECT 1 FROM audit_events WHERE action = 'ticket.marked_spam'"),
      ).toHaveLength(2);
    });
  });

  describe('cancelling', () => {
    it('removes copied people and stops replies that are still waiting', async () => {
      await receive(CUSTOMER, 'Cancel me', 'x', {
        cc: [{ address: 'copy@acme.test', name: null }],
      });
      const t = await give((await newestTicket()).reference);
      expect(t.cc).toHaveLength(1);
      await ok(
        await send('anika', 'POST', `/tickets/${t.reference}/messages`, {
          kind: 'reply',
          body: 'Hi',
        }),
      );
      await ok(await send('anika', 'POST', `/tickets/${t.reference}/cancel`));
      expect((await ticketOf(t.reference)).cc).toEqual([]);
      box.sent.length = 0;
      await sweep();
      expect(box.sent).toHaveLength(0);
      const left = await sql(
        'SELECT 1 FROM mail_messages WHERE work_item_id = $1 AND from_address IS NOT NULL',
        [t.id],
      );
      expect(left).toHaveLength(0);
    });
  });

  describe('attachments', () => {
    it('does not save the files of mail that is set aside', async () => {
      const before = await sql<{ n: string }>('SELECT count(*) AS n FROM attachments');
      let loaded = false;
      await receive('spammer@junk.test', 'Blocked with a file', 'x', {
        attachments: [
          {
            name: 'a.txt',
            contentType: 'text/plain',
            size: 3,
            inline: false,
            load: async () => {
              loaded = true;
              return Buffer.from('abc');
            },
          },
        ],
      });
      await receive(MAILBOX, 'From ourselves', 'x', {
        attachments: [
          {
            name: 'a.txt',
            contentType: 'text/plain',
            size: 3,
            inline: false,
            load: async () => {
              loaded = true;
              return Buffer.from('abc');
            },
          },
        ],
      });
      expect(loaded).toBe(false);
      expect((await sql<{ n: string }>('SELECT count(*) AS n FROM attachments'))[0]!.n).toBe(
        before[0]!.n,
      );
    });

    it('saves small files and leaves out files over the limit, saying so', async () => {
      const small = Buffer.from('hello file');
      await receive(CUSTOMER, 'With files', 'See attached.', {
        attachments: [
          {
            name: '../../report.txt',
            contentType: 'text/plain',
            size: small.length,
            inline: false,
            load: async () => small,
          },
          {
            name: 'huge.zip',
            contentType: 'application/zip',
            size: 2 * 1024 * 1024,
            inline: false,
            load: async () => {
              throw new Error('should not be loaded');
            },
          },
          {
            name: 'logo.png',
            contentType: 'image/png',
            size: 10,
            inline: true,
            load: async () => Buffer.from('x'),
          },
        ],
      });
      const t = await newestTicket();
      const [m] = await messagesOf(t.reference);
      expect(m!.attachments.map((a) => a.fileName)).toEqual(['report.txt']);
      expect(m!.body).toContain('Not saved: huge.zip (over the 1 MB limit)');
    });
  });

  describe('automatic answer and first response', () => {
    it('answers a new ticket from the template, once, and that counts as the first response', async () => {
      await ok(
        await send(
          'admin',
          'PUT',
          '/mail/settings',
          settings({
            autoReply: {
              enabled: true,
              subject: 'We got your request, {{customer}}',
              body: 'Hi {{customer}}, your ticket number is {{ticket}} ({{subject}}).',
            },
          }),
        ),
      );
      box.sent.length = 0;
      await receive('lerato.client@acme.test', 'Router offline', 'Please help');
      const t = await newestTicket();
      expect(box.sent).toHaveLength(1);
      expect(box.sent[0]).toMatchObject({
        to: ['lerato.client@acme.test'],
        subject: `[${t.reference}] We got your request, Pat Customer`,
        text: `Hi Pat Customer, your ticket number is ${t.reference} (Router offline).`,
      });
      expect(await ticketOf(t.reference)).toMatchObject({ sla: { response: { state: 'met' } } });
      // Answers to that conversation never get another automatic answer.
      box.sent.length = 0;
      await receive('lerato.client@acme.test', `Re: [${t.reference}] Router offline`, 'Thanks');
      expect(box.sent).toHaveLength(0);
      // The same person writing in again a moment later is not answered twice.
      await receive('lerato.client@acme.test', 'Another problem', 'Also this');
      expect(box.sent).toHaveLength(0);
    });

    it('is not sent while the template is switched off', async () => {
      await ok(await send('admin', 'PUT', '/mail/settings', settings()));
      box.sent.length = 0;
      await receive('another@acme.test', 'No auto reply', 'x');
      expect(box.sent).toHaveLength(0);
    });
  });

  describe('trouble', () => {
    it('retries a throttled email later and sends it when the mailbox allows', async () => {
      await receive(CUSTOMER, 'Retry me', 'x');
      const t = await give((await newestTicket()).reference);
      box.sent.length = 0;
      box.failSends = 2;
      await ok(
        await send('anika', 'POST', `/tickets/${t.reference}/messages`, {
          kind: 'reply',
          body: 'Answer',
        }),
      );
      await sweep();
      expect(box.sent).toHaveLength(0);
      const waiting = await sql<{ attempts: number; last_error: string }>(
        'SELECT attempts, last_error FROM mail_outbox WHERE sent_at IS NULL AND failed_at IS NULL',
      );
      // Being asked to wait is not a failed try.
      expect(waiting[0]).toMatchObject({ attempts: 0 });
      // Not before its time...
      await sweep();
      expect(box.sent).toHaveLength(0);
      // ...then again, and again.
      await db.pool.query(
        'UPDATE mail_outbox SET next_attempt_at = now() WHERE sent_at IS NULL AND failed_at IS NULL',
      );
      await sweep();
      await db.pool.query(
        'UPDATE mail_outbox SET next_attempt_at = now() WHERE sent_at IS NULL AND failed_at IS NULL',
      );
      await sweep();
      expect(box.sent).toHaveLength(1);
      expect(
        await sql('SELECT 1 FROM mail_outbox WHERE sent_at IS NULL AND failed_at IS NULL'),
      ).toHaveLength(0);
    });

    it('gives up after too many tries and tells the admins and the agent', async () => {
      await receive(CUSTOMER, 'Never delivered', 'x');
      const t = await give((await newestTicket()).reference);
      await ok(
        await send('anika', 'POST', `/tickets/${t.reference}/messages`, {
          kind: 'reply',
          body: 'Lost',
        }),
      );
      await db.pool.query(
        'UPDATE mail_outbox SET attempts = 7 WHERE sent_at IS NULL AND failed_at IS NULL',
      );
      await db.pool.query('DELETE FROM notifications');
      box.failSends = 99;
      box.sendError = new Error('The mailbox refused it');
      await sweep();
      box.failSends = 0;
      box.sendError = null;
      expect(
        await sql(
          "SELECT 1 FROM mail_outbox WHERE failed_at IS NOT NULL AND last_error <> 'Ticket cancelled'",
        ),
      ).toHaveLength(1);
      const told = await sql<{ user_id: string; kind: string }>(
        'SELECT user_id, kind FROM notifications',
      );
      expect(told.every((n) => n.kind === 'mail')).toBe(true);
      expect(told.map((n) => n.user_id).sort()).toEqual(
        [users.get('admin'), users.get('anika')].sort(),
      );
    });

    it('records a failing mailbox, alerts the admins once after 10 minutes, and recovers', async () => {
      await db.pool.query('DELETE FROM notifications');
      box.failWith = new MailThrottledError(30, 'Mailbox unavailable');
      await sweep();
      let view = await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings'));
      expect(view.status.failingSince).not.toBeNull();
      expect(view.status.lastError).toBe('Mailbox unavailable');
      expect(await sql('SELECT 1 FROM notifications')).toHaveLength(0); // not yet
      await db.pool.query("UPDATE mail_settings SET failing_since = now() - interval '11 minutes'");
      await sweep();
      await sweep(); // again: still only one alert
      const alerts = await sql<{ user_id: string; title: string }>(
        'SELECT user_id, title FROM notifications',
      );
      expect(alerts).toEqual([{ user_id: users.get('admin'), title: 'Email is not working' }]);
      box.failWith = null;
      await sweep();
      view = await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings'));
      expect(view.status).toMatchObject({ failingSince: null, lastError: null });
      expect(view.status.lastCheckedAt).not.toBeNull();
    });

    it('sets an email aside, and tells the admins, if it keeps failing to import', async () => {
      const delivered = box.deliver({
        from: { address: CUSTOMER, name: null },
        subject: 'Poison',
        text: 'x',
      });
      Object.defineProperty(delivered, 'attachments', {
        get: () => {
          throw new Error('cannot read this email');
        },
      });
      await db.pool.query('DELETE FROM notifications');
      for (let i = 0; i < 5; i++) await sweep();
      expect(box.unread().find((m) => m.providerId === delivered.providerId)).toBeUndefined();
      expect(
        (await sql<{ title: string }>('SELECT title FROM notifications')).map((n) => n.title),
      ).toContain('Could not turn an email into a ticket');
    });
  });

  describe('reply fonts and the HTML signature', () => {
    const woff2 = (extra = 64) => Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(extra, 1)]);

    async function upload(
      who: string,
      fields: Record<string, string>,
      file: { name: string; bytes: Buffer } | null = { name: 'a.woff2', bytes: woff2() },
    ) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.set(k, v);
      if (file) form.set('file', new Blob([new Uint8Array(file.bytes)]), file.name);
      return fetch(`${base}/mail/fonts`, {
        method: 'POST',
        headers: { cookie: await as(who) },
        body: form,
      });
    }
    const good = {
      name: 'Aptos Mono',
      style: 'mono',
      licenceConfirmed: 'true',
      licenceNote: 'Mine',
    };

    it('cleans a pasted signature: keeps formatting, drops scripts and unsafe addresses', async () => {
      const dirty =
        '<p style="color:#c00;font-weight:bold;position:fixed" onclick="x()">Hi</p>' +
        '<script>alert(1)</script><style>p{}</style>' +
        '<a href="javascript:alert(1)">bad</a><a href="https://example.com/x">good</a>' +
        '<img src="data:image/svg+xml;base64,AAAA"><img src="data:image/png;base64,iVBORw0KGgo=" width="40">' +
        '<table><tr><td style="background-color:#eee">{{agent}}</td></tr></table>';
      const view = await ok<MailSettingsView>(
        await send('admin', 'PUT', '/mail/settings', settings({ signature: dirty })),
      );
      const html = view.signature!;
      expect(html).toContain('color:#c00');
      expect(html).toContain('font-weight:bold');
      expect(html).not.toMatch(/position|onclick|script|<style|javascript:|svg/i);
      expect(html).toContain('https://example.com/x');
      expect(html).toContain('data:image/png;base64,iVBORw0KGgo=');
      expect(html).toContain('<table');
      expect(html).toContain('{{agent}}');
    });

    it('cleans pasted HTML for the editor, for admins only', async () => {
      const res = await ok<{ html: string }>(
        await send('admin', 'POST', '/mail/signature/clean', {
          html: '<b onmouseover="x()">Hi</b><script>1</script>',
        }),
      );
      expect(res.html).toBe('<b>Hi</b>');
      expect((await send('anika', 'POST', '/mail/signature/clean', { html: 'x' })).status).toBe(
        403,
      );
    });

    it('cleans what is stored again on the way out, and never escapes it twice', async () => {
      await sql(
        `UPDATE mail_settings SET signature = '<b onclick="x()">Smith &amp; Co</b><script>1</script>'`,
      );
      const view = await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings'));
      expect(view.signature).toBe('<b>Smith &amp; Co</b>');
      // Saving what the editor shows keeps it as it is.
      const saved = await ok<MailSettingsView>(
        await send('admin', 'PUT', '/mail/settings', settings({ signature: view.signature })),
      );
      expect(saved.signature).toBe('<b>Smith &amp; Co</b>');
    });

    it('keeps the chosen font when a save does not mention it', async () => {
      const [font] = (await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings')))
        .fonts;
      if (font) await sql('UPDATE mail_settings SET reply_font_id = $1', [font.id]);
      const rest: Record<string, unknown> = settings();
      delete rest.replyFontId;
      const saved = await ok<MailSettingsView>(await send('admin', 'PUT', '/mail/settings', rest));
      expect(saved.replyFontId).toBe(font?.id ?? null);
    });

    it('needs the licence tick, a real font file of the stated type, and admin rights', async () => {
      expect((await upload('admin', { ...good, licenceConfirmed: 'false' })).status).toBe(400);
      expect((await upload('admin', good, null)).status).toBe(400);
      expect(
        (await upload('admin', good, { name: 'a.woff2', bytes: Buffer.from('not a font at all') }))
          .status,
      ).toBe(400);
      // A real woff2 renamed .ttf is not accepted either.
      expect((await upload('admin', good, { name: 'a.ttf', bytes: woff2() })).status).toBe(400);
      expect((await upload('admin', { ...good, name: 'x";}</style>' })).status).toBe(400);
      expect((await upload('anika', good)).status).toBe(403);
      const big = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(5 * 1024 * 1024 + 1)]);
      expect((await upload('admin', good, { name: 'a.woff2', bytes: big })).status).toBeGreaterThan(
        399,
      );
    });

    it('records who uploaded it and that they confirmed the licence', async () => {
      const res = await upload('admin', good);
      expect(res.status).toBeLessThan(300);
      const font = (await res.json()) as MailFontView;
      expect(font).toMatchObject({ name: 'Aptos Mono', style: 'mono', format: 'woff2' });
      expect(font.uploadedBy).toBeTruthy();
      const audit = await sql(
        "SELECT details FROM audit_events WHERE action = 'mail.font_uploaded'",
      );
      expect(audit[0]!.details).toMatchObject({ font: 'Aptos Mono', licenceConfirmed: true });
      expect((await upload('admin', good)).status).toBe(400); // same name
    });

    it('uses the chosen font only in the sent reply, with fall-backs, and serves the file', async () => {
      const fonts = (await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings')))
        .fonts;
      const font = fonts[0]!;
      await ok(
        await send(
          'admin',
          'PUT',
          '/mail/settings',
          settings({
            replyFontId: font.id,
            signature: '<p>Regards<br>{{agent}}<img src="data:image/png;base64,iVBORw0KGgo="></p>',
          }),
        ),
      );
      const reply = await ok<{ stack: string; font: { id: string } }>(
        await send('anika', 'GET', '/mail/reply-font'),
      );
      expect(reply.stack).toBe("'Aptos Mono', 'Courier New', monospace");
      const file = await fetch(`${base}/mail/fonts/${font.id}/file`, {
        headers: { cookie: await as('anika') },
      });
      expect(file.status).toBe(200);
      expect(file.headers.get('content-type')).toBe('font/woff2');
      expect(file.headers.get('x-content-type-options')).toBe('nosniff');

      await receive(CUSTOMER, 'Font check', 'hello');
      const given = await give((await newestTicket()).reference);
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${given.reference}/messages`, {
          kind: 'reply',
          body: 'Use <b>tray</b> 2\nthanks',
        }),
      );
      await sweep();
      const out = box.sent[0]!;
      expect(out.html).toContain("font-family:'Aptos Mono', 'Courier New', monospace");
      expect(out.html).toContain('Use &lt;b&gt;tray&lt;/b&gt; 2<br>thanks'); // text is escaped
      expect(out.html).toContain('Anika M');
      // Exchange puts a newline after every <br>; with pre-wrap each would show as an extra blank line.
      expect(out.html).not.toContain('white-space');
      expect(out.html).toContain('cid:'); // the picture is inline, not data
      expect(out.html).not.toContain('data:image');
      expect(out.attachments.some((a) => a.contentId && a.contentType === 'image/png')).toBe(true);
      expect(out.text).toContain('Use <b>tray</b> 2\nthanks');
      expect(out.text).toContain('Regards');
      expect(out.text).not.toContain('<img');

      // Internal notes are never emailed, so the font never touches them.
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${given.reference}/messages`, {
          kind: 'note',
          body: 'private',
        }),
      );
      await sweep();
      expect(box.sent).toHaveLength(0);
    });

    it('sends a reply as plain text with the name only when no signature or font is set', async () => {
      await sql('UPDATE mail_settings SET signature = NULL, reply_font_id = NULL');
      await receive(CUSTOMER, 'No signature', 'hello');
      const ticket = await give((await newestTicket()).reference);
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'reply',
          body: 'Done.',
        }),
      );
      await sweep();
      const out = box.sent[0]!;
      expect(out.html).not.toContain('font-family');
      expect(out.text).toBe('Done.\n\nAnika M');
    });

    it('sends the automatic reply as cleaned HTML in the reply font, with values escaped', async () => {
      const [font] = (await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings')))
        .fonts;
      const view = await ok<MailSettingsView>(
        await send(
          'admin',
          'PUT',
          '/mail/settings',
          settings({
            replyFontId: font!.id,
            autoReply: {
              enabled: true,
              subject: 'Got it',
              body: '<p onclick="x()">Hi {{customer}}, ticket {{ticket}}</p><script>1</script><p><b>Byte Size Support Team</b></p><p>{{agent}}</p>',
            },
          }),
        ),
      );
      expect(view.autoReply.body).not.toMatch(/script|onclick/);
      box.sent.length = 0;
      box.deliver({
        from: { address: 'someone@fonts.test', name: '<i>Pat</i>' },
        subject: 'Auto check',
        text: 'hello',
      });
      await sweep();
      const out = box.sent[0]!;
      expect(out.html).toContain('font-family:');
      expect(out.html).toContain('<b>Byte Size Support Team</b>');
      expect(out.html).not.toContain('<i>Pat');
      expect(out.html).toContain('The support team');
      expect(out.text).toContain('Byte Size Support Team');
      expect(out.text).not.toContain('<b>');
    });

    it('puts the agent’s name above a signature that does not use {{agent}}', async () => {
      await sql("UPDATE mail_settings SET signature = '<p>Example Support Team</p>'");
      await receive(CUSTOMER, 'Name above', 'hello');
      const ticket = await give((await newestTicket()).reference);
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${ticket.reference}/messages`, {
          kind: 'reply',
          body: 'Done.',
        }),
      );
      await sweep();
      expect(box.sent[0]!.html).toContain('<div>Anika M</div><p>Example Support Team</p>');
    });

    it('tells agents whether public replies will be emailed', async () => {
      const before = await sql('SELECT enabled FROM mail_settings');
      await sql('UPDATE mail_settings SET enabled = false');
      expect(
        (await ok<{ emailOn: boolean }>(await send('anika', 'GET', '/mail/reply-font'))).emailOn,
      ).toBe(false);
      await sql('UPDATE mail_settings SET enabled = true');
      expect(
        (await ok<{ emailOn: boolean }>(await send('anika', 'GET', '/mail/reply-font'))).emailOn,
      ).toBe(true);
      await sql('UPDATE mail_settings SET enabled = $1', [before[0]!.enabled]);
    });

    it('lists the bundled free fonts and adds one with a click, with its open licence', async () => {
      const list = await ok<{ slug: string; name: string; added: boolean }[]>(
        await send('admin', 'GET', '/mail/fonts/recommended'),
      );
      expect(list.map((f) => f.name)).toEqual([
        'IBM Plex Mono',
        'Inconsolata',
        'Roboto Mono',
        'Open Sans',
        'Lato',
        'Noto Sans',
        'Ubuntu Mono',
      ]);
      expect(list.every((f) => !f.added)).toBe(true);
      const font = await ok<MailFontView>(
        await send('admin', 'POST', '/mail/fonts/recommended', { slug: 'inconsolata' }),
      );
      expect(font).toMatchObject({ name: 'Inconsolata', style: 'mono', format: 'woff2' });
      expect(font.licenceNote).toContain('SIL Open Font License 1.1');
      expect(font.licenceNote).toContain('https://openfontlicense.org');
      const file = await fetch(`${base}/mail/fonts/${font.id}/file`, {
        headers: { cookie: await as('anika') },
      });
      expect(
        Buffer.from(await file.arrayBuffer())
          .subarray(0, 4)
          .toString(),
      ).toBe('wOF2');
      const again = await send('admin', 'POST', '/mail/fonts/recommended', { slug: 'inconsolata' });
      expect(again.status).toBe(400);
      expect(
        (await send('admin', 'POST', '/mail/fonts/recommended', { slug: 'nope' })).status,
      ).toBe(404);
      expect(
        (await send('anika', 'POST', '/mail/fonts/recommended', { slug: 'lato' })).status,
      ).toBe(403);
      const after = await ok<{ name: string; added: boolean }[]>(
        await send('admin', 'GET', '/mail/fonts/recommended'),
      );
      expect(after.find((f) => f.name === 'Inconsolata')!.added).toBe(true);
      const audit = await sql(
        "SELECT details FROM audit_events WHERE action = 'mail.font_uploaded' AND details->>'bundled' = 'inconsolata'",
      );
      expect(audit).toHaveLength(1);
      await sql("DELETE FROM mail_fonts WHERE name = 'Inconsolata'");
    });

    it('ships every recommended font as a real woff2 with its own licence text', async () => {
      const { RECOMMENDED_FONTS, readRecommended, licenceNoteFor } =
        await import('./recommended-fonts');
      const { readFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const expected = {
        OFL: /SIL OPEN FONT LICENSE Version 1\.1/i,
        UFL: /UBUNTU FONT LICENCE Version 1\.0/i,
      };
      for (const f of RECOMMENDED_FONTS) {
        expect((await readRecommended(f)).subarray(0, 4).toString(), f.slug).toBe('wOF2');
        const licence = await readFile(
          join(__dirname, '../../fonts', f.slug, 'LICENSE.txt'),
          'utf8',
        );
        expect(licence, f.slug).toMatch(expected[f.licence]);
        // The Ubuntu Font Licence needs the copyright notice to travel with the font too.
        if (f.licence === 'UFL') expect(licence).toMatch(/Copyright .*Canonical Ltd/);
        expect(licenceNoteFor(f), f.slug).toContain(
          f.licence === 'OFL' ? 'Open Font License' : 'Ubuntu Font Licence',
        );
      }
      expect(RECOMMENDED_FONTS.map((f) => f.slug)).toContain('ubuntu-mono');
    });

    it('removes a font, un-choosing it, and hides fonts from other organisations', async () => {
      const [font] = (await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings')))
        .fonts;
      await upload('admin', { ...good, name: 'Second Font' });
      await sql('UPDATE mail_settings SET reply_font_id = $1', [font!.id]);
      const res = await fetch(`${base}/mail/fonts/${font!.id}`, {
        method: 'DELETE',
        headers: { cookie: await as('admin') },
      });
      expect(res.status).toBe(204);
      const view = await ok<MailSettingsView>(await send('admin', 'GET', '/mail/settings'));
      expect(view.replyFontId).toBeNull();
      expect(view.fonts.map((f) => f.name)).toEqual(['Second Font']);
    });
  });

  describe('signatures per group and person', () => {
    let ref: string;
    const ORG_SIG = '<p>Org team {{agent}}</p>';
    const putSig = (who: string, path: string, signature: string | null) =>
      send(who, 'PUT', `/signatures/${path}`, { signature });
    const lastBody = async () => {
      box.sent.length = 0;
      await ok(
        await send('anika', 'POST', `/tickets/${ref}/messages`, { kind: 'reply', body: 'Done.' }),
      );
      await sweep();
      return box.sent[0]!.html ?? '';
    };

    beforeAll(async () => {
      await ok(await send('admin', 'PUT', '/mail/settings', settings({ signature: null })));
      await receive(CUSTOMER, 'Signature check', 'Hello.');
      ref = (await give((await newestTicket()).reference)).reference;
    });

    it('lets only super admins set the organisation signature', async () => {
      expect((await putSig('lerato', 'organisation', ORG_SIG)).status).toBe(403);
      await ok(await putSig('admin', 'organisation', ORG_SIG));
      expect(await lastBody()).toContain('Org team Anika M');
    });

    it('uses the nearest group above the person, then the person’s own', async () => {
      const dept = nodes.get('Support')!;
      const team = nodes.get('Service Desk')!;
      await ok(await putSig('lerato', `nodes/${dept}`, '<p>Support dept</p>'));
      expect(await lastBody()).toContain('Support dept');
      await ok(await putSig('lerato', `nodes/${team}`, '<p>Service Desk team</p>'));
      expect(await lastBody()).toContain('Service Desk team');
      await ok(await putSig('lerato', `users/${users.get('anika')}`, '<p>Just for Anika</p>'));
      const html = await lastBody();
      expect(html).toContain('Just for Anika');
      expect(html).not.toContain('Service Desk team');
      // The person's box in the settings popup says where it comes from.
      const view = await ok<{ own: string; inherited: { source: { name: string } } }>(
        await send('lerato', 'GET', `/signatures/users/${users.get('anika')}`),
      );
      expect(view.own).toContain('Just for Anika');
      expect(view.inherited.source.name).toBe('Service Desk');
    });

    it('falls back when a signature is cleared', async () => {
      await ok(await putSig('lerato', `users/${users.get('anika')}`, null));
      await ok(await putSig('lerato', `nodes/${nodes.get('Service Desk')!}`, ''));
      expect(await lastBody()).toContain('Support dept');
    });

    it('keeps agents, team leads and other branches out', async () => {
      const team = nodes.get('Service Desk')!;
      expect((await putSig('anika', `users/${users.get('anika')}`, '<p>mine</p>')).status).toBe(
        403,
      );
      expect((await putSig('thabo', `nodes/${team}`, '<p>x</p>')).status).toBe(403);
      // A manager of another branch cannot edit this one.
      expect((await putSig('priya', `nodes/${team}`, '<p>x</p>')).status).toBe(403);
      expect((await putSig('priya', `users/${users.get('anika')}`, '<p>x</p>')).status).toBe(403);
      // The Mail settings page no longer sends a signature, and saving it keeps the signature.
      const kept = await ok<MailSettingsView>(
        await send('admin', 'PUT', '/mail/settings', {
          enabled: true,
          mailboxAddress: MAILBOX,
          defaultTypeId: null,
          autoReply: { enabled: false, subject: '', body: '' },
        }),
      );
      expect(kept.signature).toContain('Org team');
    });

    it('cleans what is saved', async () => {
      const view = await ok<{ own: string }>(
        await putSig(
          'admin',
          `nodes/${nodes.get('Projects')!}`,
          '<b onclick="x()">Hi</b><script>1</script>',
        ),
      );
      expect(view.own).toBe('<b>Hi</b>');
    });
  });

  describe('closing notes', () => {
    const notes = {
      resolved: 'Hi {{customer}}, {{ticket}} is sorted. Review us: {{feedback_link}}\n{{agent}}',
      feedbackUrl: 'https://reviews.example.test/us',
      noResponse: {
        enabled: true,
        subject: 'Closing {{ticket}}',
        body: '<p>We closed {{ticket}} “{{subject}}”.</p>',
      },
    };
    let ref: string;

    beforeAll(async () => {
      await ok(await send('admin', 'PUT', '/mail/settings', settings({ closingNotes: notes })));
      await receive(CUSTOMER, 'Closing check', 'Hello.');
      ref = (await give((await newestTicket()).reference)).reference;
    });

    it('fills the Resolved note for the reply box', async () => {
      const res = await ok<{ note: string }>(
        await send('anika', 'GET', `/tickets/${ref}/closing-note`),
      );
      expect(res.note).toContain('Hi Pat Customer');
      expect(res.note).toContain(ref);
      expect(res.note).toContain('https://reviews.example.test/us');
      expect(res.note).toContain('Anika M');
    });

    it('sends the No Response note once, to the customer', async () => {
      box.sent.length = 0;
      await ok(await send('anika', 'PATCH', `/tickets/${ref}`, { status: 'closed_no_response' }));
      await sweep();
      expect(box.sent).toHaveLength(1);
      expect(box.sent[0]).toMatchObject({ to: [CUSTOMER], subject: `[${ref}] Closing ${ref}` });
      expect(box.sent[0]!.html).toContain('We closed');
      box.sent.length = 0;
      await ok(await send('anika', 'PATCH', `/tickets/${ref}`, { status: 'open' }));
      await ok(await send('anika', 'PATCH', `/tickets/${ref}`, { status: 'closed_no_response' }));
      await sweep();
      expect(box.sent).toHaveLength(0);
    });

    it('sends nothing when it is switched off, and refuses a bad link', async () => {
      await receive(CUSTOMER, 'Closing check two', 'Hello.');
      const second = (await give((await newestTicket()).reference)).reference;
      await ok(
        await send(
          'admin',
          'PUT',
          '/mail/settings',
          settings({
            closingNotes: { ...notes, noResponse: { ...notes.noResponse, enabled: false } },
          }),
        ),
      );
      box.sent.length = 0;
      await ok(
        await send('anika', 'PATCH', `/tickets/${second}`, { status: 'closed_no_response' }),
      );
      await sweep();
      expect(box.sent).toHaveLength(0);
      const bad = await send(
        'admin',
        'PUT',
        '/mail/settings',
        settings({ closingNotes: { ...notes, feedbackUrl: 'javascript:alert(1)' } }),
      );
      expect(bad.status).toBe(400);
    });
  });

  describe('virus scanning', () => {
    const file = (name: string) => ({
      name,
      contentType: 'text/plain',
      size: 5,
      inline: false,
      load: async () => Buffer.from('hello'),
    });
    afterAll(() => {
      scanner.result = { status: 'clean' };
    });

    it('drops an infected file, says so in the message and tells the admins', async () => {
      scanner.result = { status: 'infected', signature: 'Eicar-Test-Signature' };
      await db.pool.query('DELETE FROM notifications');
      await receive(CUSTOMER, 'Bad file', 'See attached.', { attachments: [file('bad.exe')] });
      const t = await newestTicket();
      const [m] = await messagesOf(t.reference);
      expect(m!.attachments).toEqual([]);
      expect(m!.body).toContain('bad.exe (removed: a virus was found)');
      // The notice names the ticket and opens it, not the mail settings.
      const told = await sql<{ title: string; ticket_reference: string | null }>(
        "SELECT title, ticket_reference FROM notifications WHERE title LIKE 'A virus was blocked%'",
      );
      expect(told.length).toBeGreaterThan(0);
      expect(told[0]!.title).toBe(`A virus was blocked on #${t.reference}`);
      expect(told[0]!.ticket_reference).toBe(t.reference);
    });

    it('keeps a file locked while the scanner is down, then opens it once it passes', async () => {
      scanner.result = { status: 'unavailable' };
      await receive(CUSTOMER, 'Scanner down', 'See attached.', { attachments: [file('doc.txt')] });
      const t = await newestTicket();
      const [m] = await messagesOf(t.reference);
      expect(m!.attachments).toMatchObject([{ fileName: 'doc.txt', scanning: true }]);
      const url = `/tickets/${t.reference}/attachments/${m!.attachments[0]!.id}`;
      expect((await send('admin', 'GET', url)).status).toBe(409);
      // Still down: stays locked and the try is counted.
      await app.get(ScanSweepService).sweepOrganisation(ORG);
      expect((await send('admin', 'GET', url)).status).toBe(409);
      scanner.result = { status: 'clean' };
      expect(await app.get(ScanSweepService).sweepOrganisation(ORG)).toBeGreaterThan(0);
      const res = await send('admin', 'GET', url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('hello');
    });

    it('removes a locked file that turns out to be infected', async () => {
      scanner.result = { status: 'unavailable' };
      await receive(CUSTOMER, 'Later infected', 'See attached.', { attachments: [file('x.txt')] });
      scanner.result = { status: 'infected', signature: 'Win.Test' };
      await app.get(ScanSweepService).sweepOrganisation(ORG);
      const t = await newestTicket();
      const [m] = await messagesOf(t.reference);
      expect(m!.attachments).toMatchObject([{ fileName: 'x.txt', removed: true }]);
      const gone = await send(
        'admin',
        'GET',
        `/tickets/${t.reference}/attachments/${m!.attachments[0]!.id}`,
      );
      expect(gone.status).toBe(404);
    });

    it('holds a reply with a file waiting for the scan, without using up its tries', async () => {
      scanner.result = { status: 'clean' };
      await receive(CUSTOMER, 'Held reply', 'Hi.');
      const t = await give((await newestTicket()).reference);
      scanner.result = { status: 'unavailable' };
      const form = new FormData();
      form.set('kind', 'reply');
      form.set('body', 'Here is the file');
      form.append('files', new Blob(['data'], { type: 'text/plain' }), 'f.txt');
      await ok(
        await fetch(`${base}/tickets/${t.reference}/messages`, {
          method: 'POST',
          headers: { cookie: await as('anika') },
          body: form,
        }),
      );
      box.sent.length = 0;
      await sweep();
      expect(box.sent).toHaveLength(0);
      const [row] = await sql<{ attempts: number; failed_at: Date | null }>(
        'SELECT attempts, failed_at FROM mail_outbox ORDER BY created_at DESC LIMIT 1',
      );
      expect(row).toMatchObject({ attempts: 0, failed_at: null });
      // Once the scan passes, the email goes out with the file.
      scanner.result = { status: 'clean' };
      await app.get(ScanSweepService).sweepOrganisation(ORG);
      await sql('UPDATE mail_outbox SET next_attempt_at = now() WHERE sent_at IS NULL');
      await sweep();
      expect(box.sent).toHaveLength(1);
      expect(box.sent[0]!.attachments.map((a) => a.name)).toContain('f.txt');
    });

    it('refuses an agent’s infected upload', async () => {
      scanner.result = { status: 'clean' };
      await receive(CUSTOMER, 'Agent upload', 'Hi.');
      const t = await give((await newestTicket()).reference);
      scanner.result = { status: 'infected', signature: 'Eicar-Test-Signature' };
      const form = new FormData();
      form.set('kind', 'note');
      form.set('body', 'Here you go');
      form.append('files', new Blob(['virus'], { type: 'text/plain' }), 'v.txt');
      const res = await fetch(`${base}/tickets/${t.reference}/messages`, {
        method: 'POST',
        headers: { cookie: await as('anika') },
        body: form,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Eicar-Test-Signature');
    });
  });

  describe('one organisation cannot see another’s mail', () => {
    it('hides every mail table from other organisations', async () => {
      const other = '00000000-0000-4000-8000-0000000000bb';
      await db.pool.query(
        "INSERT INTO organisations (id, name, slug) VALUES ($1, 'Other', 'other')",
        [other],
      );
      for (const table of [
        'mail_settings',
        'mail_messages',
        'mail_outbox',
        'mail_blocks',
        'ticket_cc',
        'mail_fonts',
      ]) {
        const mine = await db.pool.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE organisation_id = $1`,
          [ORG],
        );
        expect(mine.rows[0].n, table).toBeGreaterThan(0);
        const seen = await withOrganisation(db.appPool, other, (client) =>
          client.query(`SELECT count(*)::int AS n FROM ${table}`),
        );
        expect(seen.rows[0].n, table).toBe(0);
      }
      // And cannot write into another organisation's rows.
      await expect(
        withOrganisation(db.appPool, other, (client) =>
          client.query(
            "INSERT INTO mail_blocks (organisation_id, pattern) VALUES ($1, 'x@y.test')",
            [ORG],
          ),
        ),
      ).rejects.toThrow();
    });
  });
});
