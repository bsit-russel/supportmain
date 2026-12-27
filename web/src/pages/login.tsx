import type { LoginRequest, LoginResponse, SignInOptions } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { AuthLayout, FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';
import { rememberTicket } from '@/lib/sign-in-return';

function MicrosoftLogo() {
  return (
    <svg viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

/** Messages for problems reported when Microsoft sends the browser back. */
const SIGN_IN_ERRORS: Record<string, string> = {
  no_account:
    'Microsoft confirmed who you are, but there is no active SupportMain account for that address. Ask an administrator to add you.',
  microsoft_cancelled: 'Microsoft sign-in was cancelled.',
  microsoft_failed: 'Microsoft sign-in didn’t work. Please try again.',
  microsoft_unavailable: 'Microsoft sign-in is not set up yet.',
  account_disabled: 'This account is disabled. Please contact your administrator.',
  signed_out_idle:
    'You were signed out because you weren’t active for a while. Please sign in again.',
};

function readSignInError(): string | null {
  const code = new URLSearchParams(window.location.search).get('signin_error');
  return code ? (SIGN_IN_ERRORS[code] ?? SIGN_IN_ERRORS.microsoft_failed!) : null;
}

function PasswordForm({ onForgot }: { onForgot: (email: string) => void }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const signIn = useMutation({
    mutationFn: (body: LoginRequest) =>
      api<LoginResponse>('/auth/login', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: (data) => queryClient.setQueryData(['me'], data),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    signIn.mutate({ email, password });
  }

  return (
    <form onSubmit={submit} className="grid gap-2.5" noValidate>
      <div className="grid gap-2">
        <Label htmlFor="email">Email address</Label>
        <Input
          id="email"
          type="email"
          autoComplete="username"
          autoFocus
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <div className="grid gap-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="password">Password</Label>
          <button
            type="button"
            className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            onClick={() => onForgot(email)}
          >
            Forgot your password?
          </button>
        </div>
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <FormError error={signIn.error} />
      <Button type="submit" disabled={signIn.isPending || !email || !password}>
        {signIn.isPending ? 'Signing in…' : 'Sign in'}
      </Button>
    </form>
  );
}

function ForgotPasswordForm({
  initialEmail,
  onBack,
}: {
  initialEmail: string;
  onBack: () => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const request = useMutation({
    mutationFn: () =>
      api<{ message: string }>('/auth/password-reset', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),
  });

  if (request.isSuccess) {
    return (
      <>
        <p role="status" className="text-sm">
          {request.data.message}
        </p>
        <Button variant="outline" onClick={onBack}>
          Back to sign in
        </Button>
      </>
    );
  }

  return (
    <form
      className="grid gap-2.5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        request.mutate();
      }}
    >
      <p className="text-sm text-muted-foreground">
        Enter your email address and we’ll send you a link to choose a new password.
      </p>
      <div className="grid gap-2">
        <Label htmlFor="reset-email">Email address</Label>
        <Input
          id="reset-email"
          type="email"
          autoComplete="username"
          autoFocus
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <FormError error={request.error} />
      <Button type="submit" disabled={request.isPending || !email}>
        {request.isPending ? 'Sending…' : 'Email me a reset link'}
      </Button>
      <Button type="button" variant="link" className="text-muted-foreground" onClick={onBack}>
        Back to sign in
      </Button>
    </form>
  );
}

export function LoginPage() {
  const options = useQuery({
    queryKey: ['sign-in-options'],
    queryFn: () => api<SignInOptions>('/auth/options'),
  });
  const [showOther, setShowOther] = useState(false);
  const [forgot, setForgot] = useState<string | null>(null);
  const [signInError] = useState(readSignInError);
  const microsoft = options.data?.microsoft ?? false;

  if (forgot !== null) {
    return (
      <AuthLayout subtitle="Reset your password">
        <ForgotPasswordForm initialEmail={forgot} onBack={() => setForgot(null)} />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout subtitle="Sign in to continue">
      {signInError && (
        <p role="alert" className="text-sm text-destructive">
          {signInError}
        </p>
      )}
      {options.isPending ? (
        <p className="text-center text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          {microsoft && (
            <Button asChild size="lg" className="w-full">
              <a href="/api/auth/microsoft" onClick={() => rememberTicket()}>
                <MicrosoftLogo />
                Sign in with Microsoft
              </a>
            </Button>
          )}
          {microsoft && !showOther ? (
            <Button
              variant="link"
              className="text-muted-foreground"
              onClick={() => setShowOther(true)}
            >
              Try another way
            </Button>
          ) : (
            <PasswordForm onForgot={(email) => setForgot(email)} />
          )}
        </>
      )}
    </AuthLayout>
  );
}
