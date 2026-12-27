import type {
  ChoosableStatus,
  MyPresence,
  PresenceLogEntry,
  PresenceStatus,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, inBackground } from '@/lib/api';

export const PRESENCE_KEY = ['presence'];
export const MY_PRESENCE_KEY = ['presence', 'me'];

export const STATUS_LABEL: Record<PresenceStatus, string> = {
  online: 'Online',
  away: 'Away',
  lunch: 'Lunch',
  dnd: 'Do not disturb',
  offline: 'Offline',
};

/** A refresh the page makes by itself must not count as activity (see `inBackground`). */
export async function quietly<T>(path: string): Promise<T> {
  let result: T | undefined;
  let failure: unknown;
  await inBackground(async () => {
    try {
      result = await api<T>(path);
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  if (failure) throw failure;
  return result as T;
}

/** Everyone's status, keyed by user id. Quietly refreshed; people without access see none. */
export function usePresence(): Record<string, PresenceStatus> {
  const query = useQuery({
    queryKey: PRESENCE_KEY,
    queryFn: () => quietly<Record<string, PresenceStatus>>('/presence'),
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: false,
  });
  return query.data ?? {};
}

export function useMyPresence() {
  return useQuery({
    queryKey: MY_PRESENCE_KEY,
    queryFn: () => quietly<MyPresence>('/presence/me'),
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}

export function useChoosePresence() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (pick: ChoosableStatus | { status: ChoosableStatus; minutes?: number }) =>
      api<MyPresence>('/presence/me', {
        method: 'PUT',
        body: JSON.stringify(typeof pick === 'string' ? { status: pick } : pick),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(MY_PRESENCE_KEY, saved);
      void queryClient.invalidateQueries({ queryKey: PRESENCE_KEY });
    },
  });
}

export function usePresenceLog(enabled: boolean) {
  return useQuery({
    queryKey: ['presence', 'log'],
    queryFn: () => quietly<PresenceLogEntry[]>('/presence/me/log'),
    refetchInterval: enabled ? 5_000 : false,
  });
}
