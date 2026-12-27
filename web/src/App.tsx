import type { MeResponse, ThemeView } from '@supportmain/shared';
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { applyTheme } from '@/lib/accent';
import { watchScrolling } from '@/lib/scrollbars';
import { watchSystemTheme } from '@/lib/theme';
import { AppShell } from '@/components/app-shell';
import { replacePath, usePath } from '@/lib/navigation';
import { AccountPage } from '@/pages/account';
import { SettingsPage } from '@/pages/settings/page';
import { TimekeepingPage } from '@/pages/timekeeping/page';
import { CalendarPage } from '@/pages/calendar/page';
import { TasksPage } from '@/pages/tasks/page';
import { CompanyPage } from '@/pages/customers/detail';
import { CustomersPage } from '@/pages/customers/list';
import { HomePage } from '@/pages/home/page';
import { LoginPage } from '@/pages/login';
import { MfaPage } from '@/pages/mfa';
import { ResetPasswordPage } from '@/pages/reset-password';
import { SetupPage } from '@/pages/setup';
import { TicketDetailPage } from '@/pages/tickets/detail';
import { TicketsPage } from '@/pages/tickets/list';
import type { SetupStatus } from '@supportmain/shared';
import { takeRememberedTicket } from '@/lib/sign-in-return';

/** The signed-in person, or null when signed out. */
async function fetchMe(): Promise<MeResponse | null> {
  try {
    return await api<MeResponse>('/auth/me');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      // Signed out because an admin disabled the account, or after a period of inactivity:
      // the sign-in page says so.
      if (error.code === 'account_disabled' || error.code === 'signed_out_idle') {
        window.history.replaceState(null, '', `/?signin_error=${error.code}`);
      }
      return null;
    }
    throw error;
  }
}

/** Old addresses move to their new home, keeping any ?tab= with them. */
function MovedTo({ to }: { to: string }) {
  useEffect(() => replacePath(to), [to]);
  return null;
}

/** Back to the ticket someone was heading to before signing in with Microsoft. */
function ReturnToTicket() {
  useEffect(() => {
    if (window.location.pathname !== '/') return;
    const ticket = takeRememberedTicket();
    if (ticket) replacePath(ticket);
  }, []);
  return null;
}

/** Where the small Microsoft confirmation window ends up: it closes itself. */
function ReauthDonePage() {
  const ok = new URLSearchParams(window.location.search).get('result') === 'ok';
  useEffect(() => {
    window.close();
  }, []);
  return (
    <p role="status" className="p-4 text-center text-sm">
      {ok ? 'Confirmed with Microsoft.' : 'The Microsoft confirmation did not work.'} You can close
      this window and go back to SupportMain.
    </p>
  );
}

function Root() {
  const path = usePath();
  if (path === '/reset-password') return <ResetPasswordPage />;
  if (path === '/welcome') return <ResetPasswordPage invite />;
  if (path === '/reauth-done') return <ReauthDonePage />;
  return <SignedInOrLogin path={path} />;
}

function SignedInOrLogin({ path }: { path: string }) {
  const setup = useQuery({
    queryKey: ['setup'],
    queryFn: () => api<SetupStatus>('/setup'),
    staleTime: Infinity,
  });
  const me = useQuery({ queryKey: ['me'], queryFn: fetchMe });
  if (setup.data?.needed) return <SetupPage />;
  if (me.isPending || setup.isPending) return null;
  if (me.isError) {
    return (
      <p role="alert" className="p-4 text-center text-destructive">
        {me.error.message}
      </p>
    );
  }
  if (me.data && me.data.mfa !== 'verified') return <MfaPage me={me.data} />;
  if (me.data) {
    // Drop a leftover ?signin_error= from the address once signed in.
    if (new URLSearchParams(window.location.search).has('signin_error')) {
      window.history.replaceState(null, '', path);
    }
    return (
      <AppShell me={me.data} path={path}>
        <ReturnToTicket />
        {path === '/admin' ? (
          <MovedTo to={`/settings/admin${window.location.search}`} />
        ) : path === '/settings' || path.startsWith('/settings/') ? (
          <SettingsPage user={me.data.user} path={path} />
        ) : path === '/timekeeping' || path.startsWith('/timekeeping/') ? (
          <TimekeepingPage user={me.data.user} path={path} />
        ) : path === '/account' ? (
          <AccountPage me={me.data} />
        ) : path === '/tickets' ? (
          <TicketsPage />
        ) : path === '/calendar' ? (
          <CalendarPage user={me.data.user} />
        ) : path === '/tasks' ? (
          <TasksPage user={me.data.user} />
        ) : path === '/canned-responses' ? (
          <MovedTo to="/settings/admin?tab=mail" />
        ) : path === '/customers' ? (
          <CustomersPage />
        ) : path.startsWith('/customers/') ? (
          <CompanyPage key={path} id={decodeURIComponent(path.slice('/customers/'.length))} />
        ) : path.startsWith('/tickets/') ? (
          <TicketDetailPage
            key={path}
            reference={decodeURIComponent(path.slice('/tickets/'.length))}
            me={me.data}
          />
        ) : (
          <HomePage user={me.data.user} />
        )}
      </AppShell>
    );
  }
  return <LoginPage />;
}

/** Keeps the page in the install's colours (they are public, so the sign-in screen has them too). */
function ThemeColours() {
  const theme = useQuery({
    queryKey: ['theme'],
    queryFn: () => api<ThemeView>('/theme'),
    staleTime: 60_000,
  });
  useEffect(() => {
    if (theme.data) applyTheme(theme.data);
  }, [theme.data]);
  return null;
}

export function App() {
  const [queryClient] = useState(() => {
    // Any "not signed in" answer means the session has ended (signed out elsewhere, expired,
    // or the account was disabled): check again, which shows the sign-in page.
    const onError = (error: unknown) => {
      if (error instanceof ApiError && error.status === 401) {
        void client.invalidateQueries({ queryKey: ['me'] });
      }
    };
    const client: QueryClient = new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } },
    });
    return client;
  });
  useEffect(() => watchSystemTheme(), []);
  useEffect(() => watchScrolling(), []);
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeColours />
      <Root />
    </QueryClientProvider>
  );
}
