import type { UserSettings } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from '@/lib/api';
import { applyNativeScrollbars } from '@/lib/scrollbars';

export const USER_SETTINGS_KEY = ['user-settings'];

/** The signed-in person's own settings, kept on their profile so they follow them. */
export function useUserSettings() {
  return useQuery({
    queryKey: USER_SETTINGS_KEY,
    queryFn: () => api<UserSettings>('/user-settings'),
    staleTime: Infinity,
  });
}

/** Applies the saved options that change how the whole app looks. Used once, in the shell. */
export function useApplyUserSettings(): void {
  const settings = useUserSettings();
  const native = settings.data?.nativeScrollbars === true;
  useEffect(() => {
    applyNativeScrollbars(native);
    // Signing out (the shell goes away) puts the default back for the next person.
    return () => applyNativeScrollbars(false);
  }, [native]);
}
