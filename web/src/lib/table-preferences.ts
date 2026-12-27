import type { TablePreferences } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

const EMPTY: TablePreferences = { hidden: [], widths: {} };

/** Anything that isn't the saved shape counts as "no choices yet". */
function clean(value: unknown): TablePreferences {
  const v = value as Partial<TablePreferences> | null;
  if (!v || !Array.isArray(v.hidden) || typeof v.widths !== 'object' || v.widths === null) {
    return EMPTY;
  }
  return { hidden: v.hidden.filter((k) => typeof k === 'string'), widths: v.widths };
}

/**
 * A person's own choices for one data table, which columns are hidden and how wide each is
 * (as a percentage of the table), kept on their profile so they follow them to any device.
 */
export function useTablePreferences(table: string) {
  const queryClient = useQueryClient();
  const key = ['table-preferences', table];
  const query = useQuery({
    queryKey: key,
    queryFn: async () => clean(await api<TablePreferences>(`/table-preferences/${table}`)),
    staleTime: Infinity,
  });
  const save = useMutation({
    mutationFn: (next: TablePreferences) =>
      api<TablePreferences>(`/table-preferences/${table}`, {
        method: 'PUT',
        body: JSON.stringify(next),
      }),
    onMutate: (next) => {
      queryClient.setQueryData(key, next);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  return { prefs: query.data ?? EMPTY, save: save.mutate };
}
