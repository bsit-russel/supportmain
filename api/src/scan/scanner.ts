import { createConnection } from 'node:net';

export type ScanResult =
  | { status: 'clean' }
  | { status: 'infected'; signature: string }
  /** The scanner could not be reached or could not read the file; try again later. */
  | { status: 'unavailable' };

/** Checks files for viruses before anyone can download them. */
export interface VirusScanner {
  /** False when no scanner is set up (CLAMAV_HOST is empty): every file counts as clean. */
  readonly enabled: boolean;
  scan(content: Buffer): Promise<ScanResult>;
}

export const VIRUS_SCANNER = Symbol('VIRUS_SCANNER');

/** No scanner configured. */
export class NoScanner implements VirusScanner {
  readonly enabled = false;
  scan(): Promise<ScanResult> {
    return Promise.resolve({ status: 'clean' });
  }
}

const CHUNK = 64 * 1024;
const TIMEOUT_MS = 60_000;

/**
 * ClamAV's daemon (clamd) in its own container, spoken to over TCP with the INSTREAM command:
 * the file is sent in length-prefixed chunks and the daemon answers "stream: OK" or
 * "stream: <name> FOUND". Anything else (an error, a timeout, no connection) is "unavailable".
 */
export class ClamdScanner implements VirusScanner {
  readonly enabled = true;

  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  scan(content: Buffer): Promise<ScanResult> {
    return new Promise((resolve) => {
      let reply = '';
      let done = false;
      const finish = (result: ScanResult) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(result);
      };
      const socket = createConnection({ host: this.host, port: this.port });
      socket.setTimeout(TIMEOUT_MS, () => finish({ status: 'unavailable' }));
      socket.on('error', () => finish({ status: 'unavailable' }));
      socket.on('data', (data) => {
        reply += data.toString('utf8');
      });
      socket.on('close', () => {
        const text = reply.replace(/\0/g, '').trim();
        const found = /^stream:\s*(.+?)\s+FOUND$/i.exec(text);
        if (found) return finish({ status: 'infected', signature: found[1]! });
        finish(/^stream:\s*OK$/i.test(text) ? { status: 'clean' } : { status: 'unavailable' });
      });
      socket.on('connect', () => {
        socket.write('zINSTREAM\0');
        for (let at = 0; at < content.length; at += CHUNK) {
          const chunk = content.subarray(at, at + CHUNK);
          const size = Buffer.alloc(4);
          size.writeUInt32BE(chunk.length);
          socket.write(size);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4)); // a zero-length chunk ends the stream
      });
    });
  }
}
