import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';

const api = createRequire(new URL('../../api/package.json', import.meta.url));
const OTPAuth = api('otpauth');

const control = async (path, body) => {
  const res = await fetch(`http://127.0.0.1:4175${path}`, {
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
};

const admin = { email: 'admin@example.com', password: 'a long test password 1' };
const customer = 'thandi@customer.example.com';
let secret = '';
let lastCode = '';
let session;
let page;
const broken = [];

test.describe.configure({ mode: 'serial' });

// A new code each time: the server refuses one that was used already.
// The next one along is accepted too (clocks differ a little), so there is no waiting.
async function code() {
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) });
  const now = totp.generate();
  lastCode = now === lastCode ? totp.generate({ timestamp: Date.now() + 30_000 }) : now;
  return lastCode;
}

const yesterday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(
    Date.now() - 86_400_000,
  );

test.beforeAll(async ({ browser }) => {
  session = await browser.newContext();
  page = await session.newPage();
  // Anything the security headers block, or that breaks in the page, fails the run.
  page.on('pageerror', (e) => broken.push(e.message));
  page.on('console', (m) => {
    if (m.text().includes('Content Security Policy')) broken.push(m.text());
  });
});

test.afterAll(async () => {
  await session.close();
});

test.afterEach(() => {
  expect(broken).toEqual([]);
});

test('first-run setup creates the first admin, who sets up an authenticator', async () => {
  await page.goto('/');
  await page.getByLabel('Setup code').fill(await control('/setup-code'));
  await page.getByLabel('Organisation name').fill('Test Desk');
  await page.getByLabel('Your name').fill('Alex Admin');
  await page.getByLabel('Your email address').fill(admin.email);
  await page.getByLabel('Password').fill(admin.password);
  await page.getByLabel('Type it again').fill(admin.password);
  const started = page.waitForResponse('**/api/auth/mfa/setup');
  await page.locator('form button[type=submit]').click();
  secret = (await (await started).json()).secret;
  await page.getByLabel('6-digit code').fill(await code());
  await page.locator('form button[type=submit]').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: /continue|done|finish/i }).click();
  await expect(page.getByRole('link', { name: 'Tickets', exact: true })).toBeVisible();
});

test('signing in needs the password and an authenticator code', async () => {
  await session.clearCookies();
  await page.goto('/');
  await page.getByLabel('Email address').fill(admin.email);
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('incorrect');
  await page.getByLabel('Password').fill(admin.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('6-digit code').fill(await code());
  await page.locator('form button[type=submit]').click();
  await expect(page.getByRole('link', { name: 'Tickets', exact: true })).toBeVisible();
});

test('a ticket is created, replied to with logged time, and resolved', async () => {
  await page.goto('/tickets');
  await page.getByRole('button', { name: 'New ticket' }).click();
  const form = page.getByRole('dialog', { name: 'New ticket' });
  await form.getByLabel('Subject').fill('Printer is offline');
  await form.getByLabel('Type').selectOption({ label: 'Question' });
  await form.getByLabel('Requester’s email address').fill(customer);
  const team = form.getByLabel('Team', { exact: true });
  // The last choice is "No team".
  await team.selectOption(await team.locator('option').last().getAttribute('value'));
  await form.getByRole('button', { name: 'Create ticket' }).click();

  // The new ticket opens by itself.
  await expect(page).toHaveURL(/\/tickets\/.+/);
  await page.getByLabel('Public reply').fill('We have restarted the print queue.');
  await page.getByLabel('Day').fill(yesterday());
  await page.getByLabel('Start', { exact: true }).fill('10:00');
  await page.getByLabel('Duration').fill('0:30');
  await page.getByLabel('This reply resolves the ticket').check();
  await page.getByRole('button', { name: 'Send reply' }).click();
  // Resolving goes back to the list.
  await expect(page).toHaveURL(/\/tickets$/);

  const reports = await page.request.get(`/api/reports/time?from=${yesterday()}&to=${yesterday()}`);
  expect(reports.ok()).toBe(true);
  expect((await reports.json()).total).toMatchObject({ entries: 1, minutes: 30 });
});

test('an email becomes a ticket, and the reply goes back to the sender', async () => {
  // Switching email on is the admin's job: the app details first (made up, since the pretend
  // mailbox stands in for Microsoft 365), then the address and the on switch.
  const app = await page.request.put('/api/setup-wizard/microsoft', {
    data: {
      tenantId: '11111111-1111-1111-1111-111111111111',
      clientId: '22222222-2222-2222-2222-222222222222',
      clientSecret: 'a made-up secret for the test',
      signInEnabled: false,
    },
  });
  expect(app.status(), await app.text()).toBe(200);
  const current = await (await page.request.get('/api/mail/settings')).json();
  const saved = await page.request.put('/api/mail/settings', {
    data: {
      enabled: true,
      mailboxAddress: 'support@example.com',
      defaultTypeId: current.defaultTypeId,
      autoReply: current.autoReply,
    },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  await control('/deliver', {
    from: { address: customer, name: 'Thandi' },
    subject: 'Cannot reach the shared drive',
    text: 'The S drive has been missing since this morning.',
  });
  await control('/sweep');

  const all = await (await page.request.get('/api/tickets')).json();
  const tickets = all.tickets.filter((t) => t.subject === 'Cannot reach the shared drive');
  expect(tickets).toHaveLength(1);
  expect(tickets[0]).toMatchObject({ channel: 'email', status: 'new', assignee: null });
  await page.goto(`/tickets/${tickets[0].reference}`);
  await expect(page.getByText('The S drive has been missing')).toBeVisible();

  await page.getByLabel('Public reply').fill('Try it again now, please.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByLabel('Public reply')).toHaveValue('');
  const sent = await control('/sweep');
  const reply = sent.find((m) => m.text.includes('Try it again now'));
  expect(reply.to).toEqual([customer]);
  expect(reply.subject).toMatch(/^\[\d{6}-\d{4}\] Cannot reach the shared drive$/);
});

test('someone without admin rights sees no admin screens and can read nothing of them', async () => {
  const invited = await page.request.post('/api/admin/people', {
    data: { email: 'member@example.com', displayName: 'Mo Member' },
  });
  expect(invited.ok()).toBe(true);
  // What the invitation email would lead them to do, done on the server.
  await control('/password', { email: 'member@example.com', password: admin.password });

  await session.clearCookies();
  await page.goto('/');
  await page.getByLabel('Email address').fill('member@example.com');
  await page.getByLabel('Password').fill(admin.password);
  const started = page.waitForResponse('**/api/auth/mfa/setup');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  secret = (await (await started).json()).secret;
  await page.getByLabel('6-digit code').fill(await code());
  await page.locator('form button[type=submit]').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: /continue|done|finish/i }).click();

  await page.goto('/settings/admin?tab=backups');
  await expect(page.getByRole('tab', { name: 'Backups' })).toHaveCount(0);
  for (const path of ['/api/backups', '/api/updates', '/api/mail/settings', '/api/admin/people']) {
    expect((await page.request.get(path)).status(), path).toBe(403);
  }
});

test('too many wrong passwords from one address are refused', async () => {
  await session.clearCookies();
  let status = 0;
  for (let i = 0; i < 25 && status !== 429; i++) {
    const res = await page.request.post('/api/auth/login', {
      data: { email: 'nobody@example.com', password: 'wrong' },
    });
    status = res.status();
  }
  expect(status).toBe(429);
});
