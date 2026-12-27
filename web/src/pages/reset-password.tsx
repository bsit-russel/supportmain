import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { AuthLayout, FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';
import { generatePassword } from '@/lib/password';

const MIN_LENGTH = 12;

/** The token is after # in the emailed link, so it never reaches a server log. */
function readToken(): string {
  return new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
}

function goToSignIn() {
  window.location.assign('/');
}

/** Opened from the link in a password reset email, or (invite) in an invitation email. */
export function ResetPasswordPage({ invite = false }: { invite?: boolean }) {
  const title = invite ? 'Welcome to SupportMain' : 'Reset your password';
  const [token] = useState(readToken);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [generated, setGenerated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const suggest = () => {
    const fresh = generatePassword();
    setGenerated(fresh);
    setPassword(fresh);
    setConfirm(fresh);
    setCopied(false);
    setProblem(null);
  };
  const copy = () => {
    if (!generated) return;
    void navigator.clipboard?.writeText(generated).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  // Typing over a generated password puts the person back in charge of it.
  const showGenerated = generated !== null && password === generated && confirm === generated;
  const reset = useMutation({
    mutationFn: () =>
      api<void>('/auth/password-reset/complete', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      }),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (password.length < MIN_LENGTH) return setProblem(`Use at least ${MIN_LENGTH} characters.`);
    if (password !== confirm) return setProblem('The two passwords don’t match.');
    setProblem(null);
    reset.mutate();
  }

  // Check the link as soon as the page opens, so a dead link never shows a password form.
  const check = useQuery({
    queryKey: ['reset-link', token],
    queryFn: () =>
      api<{ usable: boolean }>('/auth/password-reset/check', {
        method: 'POST',
        body: JSON.stringify({ token }),
      }),
    enabled: Boolean(token),
    staleTime: Infinity,
  });

  if (!token || check.data?.usable === false) {
    return (
      <AuthLayout subtitle={title}>
        <p role="alert" className="text-sm text-destructive">
          {!token
            ? 'This link is incomplete.'
            : invite
              ? 'This invitation has expired or has already been used.'
              : 'This reset link has expired or has already been used.'}
        </p>
        <p className="text-sm text-muted-foreground">
          {invite
            ? 'If you already chose a password, sign in with it. Otherwise ask your admin to send a new invitation. Invitations work once, for 7 days.'
            : 'Ask for a new link on the sign-in page with “Forgot your password?”. Links work once, for 60 minutes.'}
        </p>
        <Button onClick={goToSignIn}>Go to sign in</Button>
      </AuthLayout>
    );
  }

  if (check.isPending && !reset.isSuccess) {
    return (
      <AuthLayout subtitle={title}>
        <p className="text-center text-sm text-muted-foreground">Checking your link…</p>
      </AuthLayout>
    );
  }

  if (check.isError) {
    return (
      <AuthLayout subtitle={title}>
        <FormError error={check.error} />
        <Button onClick={() => void check.refetch()}>Try again</Button>
      </AuthLayout>
    );
  }

  if (reset.isSuccess) {
    return (
      <AuthLayout subtitle={invite ? 'You’re all set' : 'Password changed'}>
        <p role="status" className="text-sm">
          {invite
            ? 'Your password is saved. Sign in with it, and set up your authenticator app when asked.'
            : 'Your password has been changed, and you have been signed out everywhere else. Sign in with your new password.'}
        </p>
        <Button onClick={goToSignIn}>Go to sign in</Button>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout subtitle={invite ? 'Choose your password' : 'Choose a new password'}>
      <form onSubmit={submit} className="grid gap-2.5" noValidate>
        <div className="grid gap-2">
          <Label htmlFor="new-password">New password</Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">At least {MIN_LENGTH} characters.</p>
        </div>
        <Button type="button" variant="outline" onClick={suggest}>
          {showGenerated ? 'Generate another' : 'Generate a secure password'}
        </Button>
        {showGenerated && (
          <div
            className="grid gap-2 rounded-md border bg-muted/50 p-2"
            aria-label="Generated password"
          >
            <div className="flex items-center gap-2">
              <code className="flex-1 break-all font-mono text-sm" data-testid="generated-password">
                {generated}
              </code>
              <Button type="button" variant="outline" onClick={copy}>
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Copy this password into your password manager before you continue. Once it is saved it
              can’t be shown again, and if you lose it you’ll need to reset it with “Forgot your
              password?” on the sign-in page.
            </p>
          </div>
        )}
        <div className="grid gap-2">
          <Label htmlFor="confirm-password">Type it again</Label>
          <Input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </div>
        {problem ? (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        ) : (
          <FormError error={reset.error} />
        )}
        <Button type="submit" disabled={reset.isPending || !password || !confirm}>
          {reset.isPending ? 'Saving…' : invite ? 'Set password' : 'Set new password'}
        </Button>
      </form>
    </AuthLayout>
  );
}
