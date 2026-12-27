import { request as httpRequest } from 'node:http';
import type { DnsProvider, TlsMode } from '@supportmain/shared';

/** A host name: letters, digits, dots and hyphens only, so it can't change the Caddyfile. */
const HOST =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const isHostName = (value: string): boolean => HOST.test(value);

/** Providers whose DNS challenge the proxy supports (a plug-in is built into its image). */
export const DNS_PROVIDERS: readonly DnsProvider[] = ['cloudflare'];

/** A Cloudflare API token is letters, digits, dashes and underscores. */
export const isDnsToken = (provider: DnsProvider, token: string): boolean =>
  provider === 'cloudflare' && /^[A-Za-z0-9_-]{20,120}$/.test(token);

export interface SiteConfig {
  desk: string;
  portal: string;
  kb: string;
  tlsMode: TlsMode;
  dnsProvider: DnsProvider | null;
  dnsToken: string | null;
  /** Where the uploaded certificate and key are (inside the proxy's container). */
  certFile: string;
  keyFile: string;
}

function tlsLines(site: SiteConfig): string {
  switch (site.tlsMode) {
    case 'internal':
      return '\ttls internal\n';
    case 'acme':
      return ''; // Let's Encrypt over HTTP is Caddy's default.
    case 'dns':
      if (site.dnsProvider !== 'cloudflare' || !site.dnsToken) {
        throw new Error('A DNS provider and its API token are needed for the DNS challenge.');
      }
      return `\ttls {\n\t\tdns cloudflare ${site.dnsToken}\n\t}\n`;
    case 'custom':
      return `\ttls ${site.certFile} ${site.keyFile}\n`;
  }
}

/**
 * The proxy's whole configuration for the three addresses, in Caddyfile form. It matches the
 * static deploy/caddy/Caddyfile, which is what the proxy starts from; the setup wizard
 * replaces it while running. Everything interpolated has been checked (host names, token).
 */
export function buildCaddyfile(site: SiteConfig): string {
  for (const host of [site.desk, site.portal, site.kb]) {
    if (!isHostName(host)) throw new Error(`"${host}" is not a valid address.`);
  }
  const tls = tlsLines(site);
  // "Use https only" is remembered by browsers for months and takes away "continue anyway",
  // so it is sent only with publicly trusted certificates, never the proxy's or your own.
  const hsts =
    site.tlsMode === 'internal' || site.tlsMode === 'custom'
      ? ''
      : '\theader Strict-Transport-Security "max-age=15552000"\n';
  return `{
\tadmin unix//run/caddy-admin/admin.sock|0666
}

${site.desk} {
${tls}${hsts}
\thandle_path /api/* {
\t\treverse_proxy api:3000
\t}

\thandle {
\t\treverse_proxy web:8080
\t}
}

${site.portal} {
${tls}
\trespond "The customer portal is coming in a later phase." 200
}

${site.kb} {
${tls}
\trespond "The knowledge base is coming in a later phase." 200
}
`;
}

/**
 * Sends a configuration to the proxy's admin socket (a unix socket on a volume only the API
 * and the proxy share, so no other container can reach it). The proxy keeps its old
 * configuration if it refuses this one.
 */
export function applyCaddyfile(socketPath: string, caddyfile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: '/load',
        method: 'POST',
        headers: {
          'content-type': 'text/caddyfile',
          // Reload even when the text is unchanged (a renewed certificate file).
          'cache-control': 'must-revalidate',
          'content-length': Buffer.byteLength(caddyfile),
        },
        timeout: 30_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => {
          if (response.statusCode && response.statusCode < 300) return resolve();
          const text = Buffer.concat(chunks).toString('utf8').slice(0, 500);
          reject(new Error(`The web server refused the settings: ${text || response.statusCode}`));
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('The web server did not answer.')));
    request.on('error', (error) =>
      reject(new Error(`The web server could not be reached: ${error.message}`)),
    );
    request.end(caddyfile);
  });
}
