import type { HolidayView } from '@supportmain/shared';
import { useQueries } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { holidayOn } from '@/lib/holidays';

type HolidayList = { zaHolidays: boolean; holidays: HolidayView[] };

/**
 * The organisation's public holidays for the years of the dates shown: the built-in South
 * African list, less what has been switched off, plus days added by hand. Until a year has
 * loaded it shows the built-in list. Shares its cache with Admin, Time.
 */
export function useHolidays(dates: readonly string[]): (iso: string) => string | undefined {
  const years = [...new Set(dates.map((d) => Number(d.slice(0, 4))))].sort();
  const lists = useQueries({
    queries: years.map((year) => ({
      queryKey: ['holidays', year],
      queryFn: () => api<HolidayList>(`/timesheets/holidays?year=${year}`),
      staleTime: 5 * 60_000,
    })),
  });
  return (iso) => {
    const list = lists[years.indexOf(Number(iso.slice(0, 4)))]?.data;
    if (!list) return holidayOn(iso);
    const here = list.holidays.filter((h) => h.date === iso);
    const added = here.find((h) => h.source === 'added');
    if (added) return added.name;
    return list.zaHolidays ? here.find((h) => !h.removed)?.name : undefined;
  };
}
