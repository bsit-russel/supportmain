import type { ChangelogEntry } from '@supportmain/shared';

/** Compares two versions such as 1.2.10 and 1.2.9. Returns a negative, zero or positive number. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** A plain release version: three numbers, no suffix. */
export const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/**
 * Reads CHANGELOG.md. Each version starts with a heading `## 1.2.3 - 2026-12-22` (an optional
 * `v` and brackets are fine); the lines under it are bullets. A bullet starting with
 * `Action:` is something the admin must do after updating (a recalculation, say) and is
 * shown apart. Anything else is ignored, so a bad line can't break the page.
 */
export function parseChangelog(markdown: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let current: ChangelogEntry | null = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const heading =
      /^##\s+\[?v?(\d{1,4}\.\d{1,4}\.\d{1,4})\]?(?:\s*[-–—]\s*(\d{4}-\d{2}-\d{2}))?\s*$/.exec(
        raw.trim(),
      );
    if (heading) {
      current = { version: heading[1]!, date: heading[2] ?? null, notes: [], actions: [] };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    const bullet = /^\s*[-*]\s+(.*\S)\s*$/.exec(raw);
    if (!bullet) continue;
    const text = bullet[1]!.slice(0, 600);
    const action = /^action:\s*(.*)$/i.exec(text);
    if (action) current.actions.push(action[1]!);
    else current.notes.push(text);
  }
  return entries.sort((p, q) => compareVersions(q.version, p.version));
}
