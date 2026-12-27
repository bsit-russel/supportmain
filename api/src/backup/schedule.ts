/** Pure rules for when a backup is due, how files are named, and which old ones go. */

export const FILE_PATTERN = /^supportmain-([0-9a-f]{8})-(\d{8})-(\d{6})(-before-restore)?\.smbk$/;

/** The name of the copy made of the live data just before a restore replaces it. */
export const safetyFileName = (name: string) => name.replace(/\.smbk$/, '-before-restore.smbk');

/** Only the two newest of those are kept; the nightly rules never touch them. */
export function safetyFilesToDelete(names: string[], organisationId: string): string[] {
  const prefix = organisationId.replace(/-/g, '').slice(0, 8);
  return names
    .filter((name) => {
      const match = FILE_PATTERN.exec(name);
      return match?.[1] === prefix && match[4] !== undefined;
    })
    .sort()
    .reverse()
    .slice(2);
}

/** The date (YYYY-MM-DD) and time (HH:MM:SS) in the organisation's time zone. */
export function localParts(now: Date, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

export function fileName(organisationId: string, now: Date, timeZone: string): string {
  const { date, time } = localParts(now, timeZone);
  const prefix = organisationId.replace(/-/g, '').slice(0, 8);
  return `supportmain-${prefix}-${date.replace(/-/g, '')}-${time.replace(/:/g, '')}.smbk`;
}

/**
 * Due once a day, from the set time on. A server that was off at that time does it as soon as
 * it is back.
 */
export function backupDue(
  now: Date,
  timeZone: string,
  runAt: string,
  lastScheduledOn: string | null,
): boolean {
  const { date, time } = localParts(now, timeZone);
  return time.slice(0, 5) >= runAt.slice(0, 5) && lastScheduledOn !== date;
}

/** The Monday of the week a date falls in, as a key for "one per week". */
function weekOf(day: string): string {
  const date = new Date(
    Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8))),
  );
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

/**
 * Which of this install's backups can be deleted: the newest of each of the last `daily`
 * days that have one is kept, and the newest of each of the last `weekly` weeks. The newest
 * backup is never deleted, and files of another install (or anything else) are never touched.
 */
export function filesToDelete(
  names: string[],
  organisationId: string,
  daily: number,
  weekly: number,
): string[] {
  const prefix = organisationId.replace(/-/g, '').slice(0, 8);
  const ours = names
    .filter((name) => {
      const match = FILE_PATTERN.exec(name);
      return match?.[1] === prefix && match[4] === undefined;
    })
    .sort()
    .reverse();
  const keep = new Set(ours.slice(0, 1));
  const days = new Set<string>();
  const weeks = new Set<string>();
  for (const name of ours) {
    const day = FILE_PATTERN.exec(name)![2]!;
    if (!days.has(day) && days.size < daily) {
      days.add(day);
      keep.add(name);
    }
    const week = weekOf(day);
    if (!weeks.has(week) && weeks.size < weekly) {
      weeks.add(week);
      keep.add(name);
    }
  }
  return ours.filter((name) => !keep.has(name));
}
