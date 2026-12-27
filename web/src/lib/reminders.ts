export const TASKS_KEY = ['my-tasks'];

const pad = (n: number) => String(n).padStart(2, '0');

/** An ISO time as the value of a datetime-local input (the browser's own time zone). */
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The value of a datetime-local input as an ISO time, or null when empty. */
export function fromLocalInput(value: string): string | null {
  return value ? new Date(value).toISOString() : null;
}

/** Today's date as YYYY-MM-DD in the browser's time zone. */
export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const reminderFormat = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});
export const reminderLabel = (iso: string) => reminderFormat.format(new Date(iso));

/** Asks the browser for permission to notify, when it hasn't been asked yet. */
export function askToNotify(): void {
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    void Notification.requestPermission();
  }
}

/**
 * The sound a reminder plays: a short, bright rising chime made in the browser (our own, so
 * there is no sound file or copyright to worry about).
 */
export function playReminderSound(): void {
  try {
    const ctx = new AudioContext();
    // A gentle rising run of notes (C5 E5 G5 C6) with a soft, bell-like decay.
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
      const start = ctx.currentTime + i * 0.12;
      const last = i === 3;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      // A slower attack and a lower level than before, so it is not sharp.
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + (last ? 1.1 : 0.4));
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + (last ? 1.15 : 0.45));
    });
    setTimeout(() => void ctx.close(), 1800);
  } catch {
    // No audio available: the notification still shows.
  }
}
