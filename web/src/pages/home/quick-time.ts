/** "4:05" for under an hour, "1:04:05" from an hour up. Never negative. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/**
 * The next moment the browser's clock reads the chosen "HH:mm" (today if still ahead, otherwise
 * tomorrow), or null when the text is not a time.
 */
export function nextAlarm(now: Date, hhmm: string): Date | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return null;
  const at = new Date(now);
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/** Hours and minutes of the browser clock, like "14:05". */
export function clockText(now: Date): string {
  return now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}
