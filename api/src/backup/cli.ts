import { readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { backupEnv } from './env';
import { restoreBackup } from './restore';
import { FILE_PATTERN } from './schedule';

/**
 * Restoring from the server itself (scripts/restore.sh runs this), for when the desk is
 * broken or the server is new: node dist/backup/cli.js restore <file> [--mail-off]
 */
function ask(question: string, hidden = false): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
    muted = hidden;
  });
}

async function main(): Promise<void> {
  const [command, file, ...flags] = process.argv.slice(2);
  const env = backupEnv();
  if (command === 'list') {
    const names = (await readdir(env.backupDir)).filter((n) => FILE_PATTERN.test(n)).sort();
    console.log(names.length ? names.join('\n') : 'No backups in the backups folder.');
    return;
  }
  if (command !== 'restore' || !file) throw new Error('Usage: restore <file> [--mail-off]');
  const passphrase = process.env.BACKUP_PASSPHRASE || (await ask('Backup password: ', true));
  const manifest = await restoreBackup(env, file, passphrase, {
    mailOff: flags.includes('--mail-off'),
    step: (text) => console.log(`${text}…`),
  });
  if (manifest.unreadable) {
    console.log(`${manifest.unreadable} saved passwords could not be read: type them in again.`);
  }
  console.log(
    `Restored the backup made on ${manifest.createdAt} (SupportMain ${manifest.version}).`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
