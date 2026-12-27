import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

export interface StoredFile {
  /** Where the file is, relative to the storage root. */
  key: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * Where files (attachments) are kept. Local disk now; an S3-compatible store can be added
 * behind the same interface later.
 */
export interface FileStorage {
  put(organisationId: string, content: Buffer): Promise<StoredFile>;
  open(key: string): Readable;
  /** Deletes a file that was stored but never used. Missing files are ignored. */
  remove(key: string): Promise<void>;
}

const KEY = /^[0-9a-f-]{36}\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/;

/** Files on local disk, under one folder per organisation and month. */
export class LocalDiskStorage implements FileStorage {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  private path(key: string): string {
    // Keys are only ever made here, but check anyway so no key can reach outside the root.
    if (!KEY.test(key)) throw new Error('Not a valid file key');
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('Not a valid file key');
    return path;
  }

  async put(organisationId: string, content: Buffer): Promise<StoredFile> {
    const now = new Date();
    const key = [
      organisationId,
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      randomUUID(),
    ].join('/');
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    // Write to a temporary name first, so a half-written file is never seen.
    const temporary = join(dirname(path), `.${randomUUID()}.part`);
    await writeFile(temporary, content, { flag: 'wx' });
    await rename(temporary, path);
    return {
      key,
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: content.length,
    };
  }

  open(key: string): Readable {
    return createReadStream(this.path(key));
  }

  async remove(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
}

export const FILE_STORAGE = Symbol('FILE_STORAGE');
