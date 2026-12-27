// The app for the end-to-end tests: the built API (with a pretend mailbox) on a fresh
// database, and the built web pages with nginx's security headers, /api passed through.
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// The API's own dependencies and its built files.
const api = createRequire(join(root, 'api', 'package.json'));
const dist = (file) => api(join(root, 'api', 'dist', file));

const WEB_PORT = 4173;
const API_PORT = 4174;
const CONTROL_PORT = 4175;

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('Set TEST_DATABASE_URL (see scripts/test-db.sh).');
const { Pool } = api('pg');
const admin = new Pool({ connectionString: testUrl });
const database = 'e2e_supportmain';
await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${database}`);
const adminUrl = new URL(testUrl);
adminUrl.pathname = `/${database}`;
const appPassword = 'supportmain-test';
await dist('db/migrate').runMigrations(adminUrl.toString(), appPassword);
const appUrl = new URL(adminUrl);
appUrl.username = 'supportmain_app';
appUrl.password = appPassword;

const files = await mkdtemp(join(tmpdir(), 'sm-e2e-'));
Object.assign(process.env, {
  // Switches the background timers off: the tests say when mail is looked at.
  NODE_ENV: 'test',
  APP_TIME_ZONE: 'Africa/Johannesburg',
  DATABASE_URL: appUrl.toString(),
  DESK_HOST: `localhost`,
  PORTAL_HOST: 'portal.example.com',
  KB_HOST: 'kb.example.com',
  MFA_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
  FILES_DIR: join(files, 'files'),
  UPDATER_DIR: join(files, 'updater'),
  UPDATE_CHECK: 'false',
  CLAMAV_HOST: '',
});

api('reflect-metadata');
const { Test } = api('@nestjs/testing');
const { AppModule } = dist('app.module');
const { MAIL_CONNECTORS } = dist('mail/connector');
const { FakeMailbox } = dist('mail/fake-mailbox');
const { MailService } = dist('mail/mail.service');
const { SetupService } = dist('setup/setup.service');
const { configureApp } = dist('security/configure');

const mailbox = new FakeMailbox('support@example.com');
const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(MAIL_CONNECTORS)
  .useValue({ forMailbox: async () => mailbox })
  .compile();
const app = moduleRef.createNestApplication({ logger: ['error', 'warn'] });
configureApp(app);
await app.listen(API_PORT, '127.0.0.1');

// Things a test can't do through the screen: read the server's log, be the outside world.
createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const answer = (value) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value ?? null));
  };
  try {
    if (req.url === '/setup-code') return answer(app.get(SetupService).currentCode());
    if (req.url === '/deliver') {
      const mail = JSON.parse(body);
      mailbox.deliver({ ...mail, receivedAt: new Date() });
      return answer();
    }
    if (req.url === '/sweep') {
      await app.get(MailService).sweep();
      return answer(mailbox.sent.map((m) => ({ to: m.to, subject: m.subject, text: m.text })));
    }
    if (req.url === '/password') {
      const { email, password } = JSON.parse(body);
      const owner = new Pool({ connectionString: adminUrl.toString() });
      await owner.query("UPDATE users SET password_hash = $1, status = 'active' WHERE email = $2", [
        await dist('auth/passwords').hashPassword(password),
        email,
      ]);
      await owner.end();
      return answer();
    }
    res.statusCode = 404;
    res.end();
  } catch (error) {
    res.statusCode = 500;
    res.end(String(error));
  }
}).listen(CONTROL_PORT, '127.0.0.1');

const webRoot = join(root, 'web', 'dist');
if (!existsSync(join(webRoot, 'index.html'))) throw new Error('Build first: pnpm build');
// The same headers production sends, so a page they would break fails here.
const headers = [
  ...readFileSync(join(root, 'web', 'nginx.conf'), 'utf8').matchAll(
    /add_header\s+(\S+)\s+"([^"]*)"/g,
  ),
].map((m) => [m[1], m[2]]);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

const web = createServer((req, res) => {
  if (req.url.startsWith('/api/')) {
    const proxied = request(
      { port: API_PORT, path: req.url.slice(4), method: req.method, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      },
    );
    proxied.on('error', () => res.destroy());
    req.pipe(proxied);
    return;
  }
  const path = normalize(decodeURIComponent(req.url.split('?')[0]));
  let file = join(webRoot, path);
  if (!file.startsWith(webRoot) || !existsSync(file) || !statSync(file).isFile()) {
    file = join(webRoot, 'index.html');
  }
  for (const [name, value] of headers) res.setHeader(name, value);
  res.setHeader('content-type', types[extname(file)] ?? 'application/octet-stream');
  createReadStream(file).pipe(res);
});
// Live updates (Socket.IO) upgrade to a WebSocket.
web.on('upgrade', (req, socket, head) => {
  const upstream = connect(API_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url.slice(4)} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
web.listen(WEB_PORT, '127.0.0.1');
