// Writes the update list the apps read (latest.json): node scripts/latest-json.mjs <options>
//   --version 0.1.1 --notes-file notes.md --base-url https://github.com/.../releases/download/desktop-v0.1.1
//   --windows-file SupportMain_0.1.1_x64-setup.exe --windows-sig <path to the .sig>
//   --linux-file SupportMain_0.1.1_amd64.AppImage --linux-sig <path to the .sig>
// Prints the JSON. The signatures are the update key's, made by the build.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function latestJson({ version, notes, baseUrl, platforms, date = new Date() }) {
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) throw new Error(`Odd version: ${version}`);
  if (!/^https:\/\//.test(baseUrl)) throw new Error('The download address must be https.');
  const entries = {};
  for (const [name, { file, signature }] of Object.entries(platforms)) {
    if (!signature || !signature.trim()) throw new Error(`No signature for ${name}.`);
    entries[name] = {
      signature: signature.trim(),
      url: `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(file)}`,
    };
  }
  if (Object.keys(entries).length === 0) throw new Error('No platforms.');
  return { version, notes: notes.trim(), pub_date: date.toISOString(), platforms: entries };
}

function main() {
  const args = Object.fromEntries(
    process.argv
      .slice(2)
      .map((arg, i, all) => (arg.startsWith('--') ? [arg.slice(2), all[i + 1]] : null))
      .filter(Boolean),
  );
  const platforms = {};
  if (args['windows-file'])
    platforms['windows-x86_64'] = {
      file: args['windows-file'],
      signature: readFileSync(args['windows-sig'], 'utf8'),
    };
  if (args['linux-file'])
    platforms['linux-x86_64'] = {
      file: args['linux-file'],
      signature: readFileSync(args['linux-sig'], 'utf8'),
    };
  const notes = args['notes-file'] ? readFileSync(args['notes-file'], 'utf8') : '';
  const json = latestJson({
    version: args.version,
    notes,
    baseUrl: args['base-url'],
    platforms,
  });
  process.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
