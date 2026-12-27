import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyCaddyfile, buildCaddyfile, isDnsToken, isHostName, type SiteConfig } from './caddy';

const site = (over: Partial<SiteConfig> = {}): SiteConfig => ({
  desk: 'desk.example.com',
  portal: 'help.example.com',
  kb: 'kb.example.com',
  tlsMode: 'internal',
  dnsProvider: null,
  dnsToken: null,
  certFile: '/certs/site.crt',
  keyFile: '/certs/site.key',
  ...over,
});

describe('site host names', () => {
  it('accepts proper names and refuses anything that could change the config', () => {
    expect(isHostName('desk.example.com')).toBe(true);
    expect(isHostName('a-b.example.co.za')).toBe(true);
    for (const bad of [
      'localhost',
      'https://desk.example.com',
      'desk.example.com/api',
      'desk.example.com:8443',
      'desk example.com',
      'desk.example.com {\n respond "x"\n}',
      '-bad.example.com',
      '',
    ]) {
      expect(isHostName(bad), bad).toBe(false);
    }
    expect(() => buildCaddyfile(site({ desk: 'x.test }\nevil' }))).toThrow();
  });

  it('only accepts plain DNS tokens', () => {
    expect(isDnsToken('cloudflare', 'abcdefghijklmnopqrstuvwxyz_0123456789-AB')).toBe(true);
    expect(isDnsToken('cloudflare', 'short')).toBe(false);
    expect(isDnsToken('cloudflare', 'abcdefghijklmnopqrstuvwxyz }\n tls internal')).toBe(false);
  });
});

describe('proxy configuration', () => {
  it('routes the three addresses and uses Caddy’s own certificates in internal mode', () => {
    const text = buildCaddyfile(site());
    expect(text).toContain('desk.example.com {\n\ttls internal');
    expect(text).toContain('reverse_proxy api:3000');
    expect(text).toContain('help.example.com {');
    expect(text).toContain('kb.example.com {');
    expect(text.match(/tls internal/g)).toHaveLength(3);
    expect(text).toContain('admin unix//run/caddy-admin/admin.sock');
    expect(text).not.toContain(':2019');
  });

  it('leaves Let’s Encrypt (HTTP) to Caddy’s default', () => {
    expect(buildCaddyfile(site({ tlsMode: 'acme' }))).not.toContain('tls');
  });

  it('uses the DNS challenge with the provider and token', () => {
    const token = 'abcdefghijklmnopqrstuvwxyz_0123456789-AB';
    const text = buildCaddyfile(
      site({ tlsMode: 'dns', dnsProvider: 'cloudflare', dnsToken: token }),
    );
    expect(text.match(new RegExp(`dns cloudflare ${token}`, 'g'))).toHaveLength(3);
    expect(() => buildCaddyfile(site({ tlsMode: 'dns' }))).toThrow(/token/);
  });

  it('points at the uploaded certificate files', () => {
    expect(buildCaddyfile(site({ tlsMode: 'custom' }))).toContain(
      'tls /certs/site.crt /certs/site.key',
    );
  });

  it('posts the config over the admin socket and reports a refusal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sm-sock-'));
    const socket = join(dir, 'admin.sock');
    const seen: { url?: string; type?: string; body: string }[] = [];
    let status = 200;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ url: req.url, type: req.headers['content-type'], body });
        res.statusCode = status;
        res.end(status === 200 ? '' : 'bad config');
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      await applyCaddyfile(socket, 'x');
      expect(seen[0]).toEqual({ url: '/load', type: 'text/caddyfile', body: 'x' });
      status = 400;
      await expect(applyCaddyfile(socket, 'x')).rejects.toThrow(/bad config/);
      await expect(applyCaddyfile(join(dir, 'missing.sock'), 'x')).rejects.toThrow(
        /could not be reached/,
      );
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
