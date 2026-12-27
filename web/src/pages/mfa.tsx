import type { MeResponse, MfaRecoveryCodes, MfaSetupStart } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toDataURL } from 'qrcode';
import { useState, type FormEvent } from 'react';
import { AuthLayout, FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';

function useSignOut() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>('/auth/logout', { method: 'POST' }),
    onSettled: () => queryClient.setQueryData(['me'], null),
  });
}

function useMarkVerified(me: MeResponse) {
  const queryClient = useQueryClient();
  return () => queryClient.setQueryData<MeResponse>(['me'], { ...me, mfa: 'verified' });
}

function SignOutLink() {
  const signOut = useSignOut();
  return (
    <Button
      type="button"
      variant="link"
      className="text-muted-foreground"
      onClick={() => signOut.mutate()}
    >
      Not you? Sign out
    </Button>
  );
}

function CodeInput({
  id,
  label,
  value,
  onChange,
  hint,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        autoComplete="one-time-code"
        inputMode="text"
        autoFocus
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="text-center font-mono text-lg tracking-widest"
      />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Asks for the authenticator code (or a recovery code) to finish signing in. */
function EnterCode({ me }: { me: MeResponse }) {
  const markVerified = useMarkVerified(me);
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const verify = useMutation({
    mutationFn: () =>
      api<{ usedRecoveryCode: boolean; recoveryCodesLeft: number }>('/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),
    onSuccess: (result) => {
      if (result.usedRecoveryCode) {
        setNotice(
          `You used a recovery code. ${result.recoveryCodesLeft} left. If you have lost your phone, ask an administrator to reset your authenticator.`,
        );
      } else {
        markVerified();
      }
    },
  });

  if (notice) {
    return (
      <AuthLayout subtitle="Signed in">
        <p role="status" className="text-sm">
          {notice}
        </p>
        <Button onClick={markVerified}>Continue</Button>
      </AuthLayout>
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    verify.mutate();
  }

  return (
    <AuthLayout subtitle="Enter your authenticator code">
      <form onSubmit={submit} className="grid gap-2.5" noValidate>
        <CodeInput
          id="code"
          label="6-digit code"
          value={code}
          onChange={setCode}
          hint="Open your authenticator app and enter the code for SupportMain. Lost your phone? Enter one of your recovery codes instead."
        />
        <FormError error={verify.error} />
        <Button type="submit" disabled={verify.isPending || !code.trim()}>
          {verify.isPending ? 'Checking…' : 'Continue'}
        </Button>
        <SignOutLink />
      </form>
    </AuthLayout>
  );
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = `SupportMain recovery codes\nEach code works once, if you lose your authenticator app.\n\n${codes.join('\n')}\n`;
  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'supportmain-recovery-codes.txt';
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <AuthLayout subtitle="Save your recovery codes">
      <p className="text-sm">
        If you lose your phone, each of these codes lets you sign in once. Keep them somewhere safe,
        such as a password manager. They won’t be shown again.
      </p>
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-2 gap-2 rounded-md border bg-muted p-2 text-center font-mono text-sm"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <Button variant="outline" onClick={() => void navigator.clipboard?.writeText(text)}>
          Copy
        </Button>
        <Button variant="outline" onClick={download}>
          Download
        </Button>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I have
        saved my recovery codes
      </label>
      <Button disabled={!saved} onClick={onDone}>
        Continue
      </Button>
    </AuthLayout>
  );
}

/** First sign-in: set up an authenticator app with a QR code. */
function SetUp({ me }: { me: MeResponse }) {
  const markVerified = useMarkVerified(me);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const setup = useQuery({
    queryKey: ['mfa-setup'],
    queryFn: async () => {
      const start = await api<MfaSetupStart>('/auth/mfa/setup', { method: 'POST' });
      return { ...start, qr: await toDataURL(start.uri, { margin: 1, width: 200 }) };
    },
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const confirm = useMutation({
    mutationFn: () =>
      api<MfaRecoveryCodes>('/auth/mfa/setup/confirm', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),
    onSuccess: (result) => setCodes(result.recoveryCodes),
  });

  if (codes) return <RecoveryCodes codes={codes} onDone={markVerified} />;

  return (
    <AuthLayout subtitle="Set up your authenticator app">
      <ol className="grid list-decimal gap-1 pl-5 text-sm">
        <li>
          Install an authenticator app on your phone, such as Microsoft Authenticator or Google
          Authenticator.
        </li>
        <li>In the app, add an account and scan this QR code.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      {setup.isPending && (
        <p className="text-center text-sm text-muted-foreground">Preparing your QR code…</p>
      )}
      <FormError error={setup.error} />
      {setup.data && (
        <>
          <img
            src={setup.data.qr}
            alt="QR code for your authenticator app"
            width={200}
            height={200}
            className="mx-auto rounded-md bg-white p-1"
          />
          <details className="text-center text-xs text-muted-foreground">
            <summary className="cursor-pointer">Can’t scan it?</summary>
            <p className="mt-1">Enter this key in the app instead:</p>
            <p className="font-mono break-all text-foreground">{setup.data.secret}</p>
          </details>
          <form
            className="grid gap-2.5"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              confirm.mutate();
            }}
          >
            <CodeInput id="setup-code" label="6-digit code" value={code} onChange={setCode} />
            <FormError error={confirm.error} />
            <Button type="submit" disabled={confirm.isPending || !code.trim()}>
              {confirm.isPending ? 'Checking…' : 'Turn on'}
            </Button>
          </form>
        </>
      )}
      <SignOutLink />
    </AuthLayout>
  );
}

/** The MFA step after a password (or a Microsoft sign-in without MFA). */
export function MfaPage({ me }: { me: MeResponse }) {
  return me.mfa === 'setup' ? <SetUp me={me} /> : <EnterCode me={me} />;
}
