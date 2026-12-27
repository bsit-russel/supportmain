import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION_PATTERN } from './changelog';

/** The installed version: the VERSION file copied into the image (the repository's own in development). */
export function currentVersion(): string {
  for (const file of [
    join(process.cwd(), 'VERSION'),
    join(__dirname, '..', '..', 'VERSION'),
    join(__dirname, '..', '..', '..', 'VERSION'),
  ]) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (VERSION_PATTERN.test(value)) return value;
    } catch {
      // try the next place
    }
  }
  return '0.0.0';
}
