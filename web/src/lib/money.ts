import type { Currency, TimeSettingsView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** The currencies an organisation can choose (the API holds the same list). */
export const CURRENCIES: readonly Currency[] = [
  'ZAR',
  'USD',
  'EUR',
  'GBP',
  'AUD',
  'NZD',
  'CAD',
  'AED',
  'BWP',
  'NAD',
  'MZN',
  'KES',
];

/** Cents with the currency's code, for example "ZAR 600.00"; zero shows as a dash. */
export function formatMoney(cents: number, currency: string): string {
  if (cents === 0) return '–';
  const number = new Intl.NumberFormat('en-ZA', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
  return `${currency} ${number}`;
}

/** Cents as a plain number with two decimals, for table cells whose heading names the currency. */
export function formatAmount(cents: number): string {
  if (cents === 0) return '–';
  return new Intl.NumberFormat('en-ZA', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

/** The organisation's currency code, from the time settings (ZAR until they have loaded). */
export function useCurrency(): Currency {
  const settings = useQuery({
    queryKey: ['time-settings'],
    queryFn: () => api<TimeSettingsView>('/timesheets/settings'),
  });
  return settings.data?.currency ?? 'ZAR';
}

/** An amount typed by a person (600, 600.50 or 600,50) as whole cents, or null if it isn't one. */
export function parseMoney(text: string): number | null {
  const value = Number(text.trim().replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(value) && value >= 0
    ? Math.round(value * 100)
    : null;
}
