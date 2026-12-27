import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

/**
 * The encryption of a backup file. A header (magic and a random salt), then the data in
 * chunks, each with its own AES-256-GCM tag: [length][ciphertext][tag]. The key comes from
 * the backup password with scrypt. The chunk number is the nonce, and the last chunk is
 * marked, so a changed, reordered or cut-off file is refused rather than half restored.
 */

const MAGIC = Buffer.from('SMBK1\n');
const SALT = 16;
const TAG = 16;
const CHUNK = 64 * 1024;
const HEADER = MAGIC.length + SALT;

export class BackupPasswordError extends Error {
  constructor() {
    super('The backup password is wrong, or the file is damaged.');
  }
}

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      passphrase.normalize('NFC'),
      salt,
      32,
      { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

function nonce(index: number): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(index, 8);
  return iv;
}

export async function encryptStream(passphrase: string): Promise<Transform> {
  const salt = randomBytes(SALT);
  const key = await deriveKey(passphrase, salt);
  let pending = Buffer.alloc(0);
  let index = 0;
  let started = false;
  const seal = (stream: Transform, data: Buffer, last: boolean): void => {
    if (!started) {
      stream.push(Buffer.concat([MAGIC, salt]));
      started = true;
    }
    const cipher = createCipheriv('aes-256-gcm', key, nonce(index++));
    cipher.setAAD(Buffer.from([last ? 1 : 0]));
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    stream.push(Buffer.concat([length, body, cipher.getAuthTag()]));
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      pending = Buffer.concat([pending, chunk]);
      // Keep at least one byte back, so the last chunk is always known to be the last.
      while (pending.length > CHUNK) {
        seal(this, pending.subarray(0, CHUNK), false);
        pending = pending.subarray(CHUNK);
      }
      done();
    },
    flush(done) {
      seal(this, pending, true);
      done();
    },
  });
}

export function decryptStream(passphrase: string): Transform {
  let pending = Buffer.alloc(0);
  let key: Buffer | null = null;
  let index = 0;
  let finished = false;

  const open = (body: Buffer, tag: Buffer): { data: Buffer; last: boolean } => {
    for (const last of [false, true]) {
      const decipher = createDecipheriv('aes-256-gcm', key!, nonce(index));
      decipher.setAAD(Buffer.from([last ? 1 : 0]));
      decipher.setAuthTag(tag);
      try {
        return { data: Buffer.concat([decipher.update(body), decipher.final()]), last };
      } catch {
        // Try the other marking; if neither fits, the password or the file is wrong.
      }
    }
    throw new BackupPasswordError();
  };

  const drain = async (stream: Transform): Promise<void> => {
    if (!key) {
      if (pending.length < HEADER) return;
      if (!pending.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error('This is not a SupportMain backup file.');
      }
      key = await deriveKey(passphrase, pending.subarray(MAGIC.length, HEADER));
      pending = pending.subarray(HEADER);
    }
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0);
      if (finished || length > CHUNK) throw new BackupPasswordError();
      if (pending.length < 4 + length + TAG) return;
      const chunk = open(
        pending.subarray(4, 4 + length),
        pending.subarray(4 + length, 4 + length + TAG),
      );
      index += 1;
      finished = chunk.last;
      pending = pending.subarray(4 + length + TAG);
      stream.push(chunk.data);
    }
  };

  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      pending = Buffer.concat([pending, chunk]);
      drain(this).then(() => done(), done);
    },
    flush(done) {
      if (finished && pending.length === 0) done();
      else done(new Error('The backup file is cut off. Copy it again.'));
    },
  });
}
