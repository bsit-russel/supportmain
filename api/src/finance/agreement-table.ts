import type { AgreementStatus, BillingCycle } from '@supportmain/shared';

const MONTHS: Record<Exclude<BillingCycle, 'once_off'>, number> = {
  monthly: 1,
  quarterly: 3,
  yearly: 12,
};

/** Adds whole months to a YYYY-MM-DD day, keeping the day of the month (31 January + 1 = 28/29 February). */
export function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(year, 4)}-${pad(month)}-${pad(Math.min(d, last))}`;
}

export interface AgreementDates {
  dateStart: string | null;
  dateEnd: string | null;
  cancelled: boolean;
}

/** Cancelled is set by hand; the rest follow from the dates (days compare as text). */
export function statusOf(a: AgreementDates, today: string): AgreementStatus | null {
  if (a.cancelled) return 'cancelled';
  if (!a.dateStart) return null;
  if (a.dateStart > today) return 'upcoming';
  if (a.dateEnd && a.dateEnd < today) return 'expired';
  return 'active';
}

/**
 * The next invoice date: an override if one is set, else the first date on or after today in
 * the series that starts on the start date and repeats with the billing cycle (a once-off is
 * its start date). Nothing for a cancelled or expired agreement, or once the series runs past
 * the end date.
 */
export function nextInvoiceOn(
  a: AgreementDates & { billingCycle: BillingCycle | null; override: string | null },
  today: string,
): string | null {
  const status = statusOf(a, today);
  if (status === 'cancelled' || status === 'expired') return null;
  if (a.override) return a.override;
  if (!a.dateStart || !a.billingCycle) return null;
  let next: string | null = null;
  if (a.billingCycle === 'once_off') {
    next = a.dateStart >= today ? a.dateStart : null;
  } else {
    const step = MONTHS[a.billingCycle]!;
    // Start from the start date each time so a 31st survives short months.
    for (let n = 0; n < 1200; n++) {
      const candidate = addMonths(a.dateStart, n * step);
      if (candidate >= today) {
        next = candidate;
        break;
      }
    }
  }
  return next && (!a.dateEnd || next <= a.dateEnd) ? next : null;
}
