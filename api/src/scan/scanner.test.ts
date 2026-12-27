import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ClamdScanner, NoScanner } from './scanner';

/** A stand-in for clamd that reads an INSTREAM and answers with the given text. */
function fakeClamd(
  answer: (received: Buffer) => string,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      const parts: Buffer[] = [];
      socket.on('data', (d: Buffer) => {
        parts.push(d);
        const all: Buffer = Buffer.concat(parts as Uint8Array[]);
        // The stream ends with four zero bytes.
        if (all.subarray(-4).equals(Buffer.alloc(4)) && all.toString().startsWith('zINSTREAM')) {
          socket.end(`${answer(all)}\0`);
        }
      });
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: (server.address() as AddressInfo).port }),
    );
  });
}

describe('virus scanner', () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  it('does nothing when no scanner is set up', async () => {
    const none = new NoScanner();
    expect(none.enabled).toBe(false);
    expect(await none.scan()).toEqual({ status: 'clean' });
  });

  it('passes a clean file and sends it in length-prefixed chunks', async () => {
    let seen: Buffer = Buffer.alloc(0);
    const { server, port } = await fakeClamd((got) => {
      seen = got;
      return 'stream: OK';
    });
    servers.push(server);
    const big = Buffer.alloc(150_000, 7);
    expect(await new ClamdScanner('127.0.0.1', port).scan(big)).toEqual({ status: 'clean' });
    expect(seen.subarray(0, 10).toString()).toBe('zINSTREAM\0');
    expect(seen.readUInt32BE(10)).toBe(64 * 1024);
  });

  it('reports a found virus by name', async () => {
    const { server, port } = await fakeClamd(() => 'stream: Eicar-Test-Signature FOUND');
    servers.push(server);
    expect(await new ClamdScanner('127.0.0.1', port).scan(Buffer.from('x'))).toEqual({
      status: 'infected',
      signature: 'Eicar-Test-Signature',
    });
  });

  it('calls an error reply or an unreachable daemon unavailable', async () => {
    const { server, port } = await fakeClamd(() => 'INSTREAM size limit exceeded. ERROR');
    servers.push(server);
    expect(await new ClamdScanner('127.0.0.1', port).scan(Buffer.from('x'))).toEqual({
      status: 'unavailable',
    });
    server.close();
    expect(await new ClamdScanner('127.0.0.1', port).scan(Buffer.from('x'))).toEqual({
      status: 'unavailable',
    });
  });
});
