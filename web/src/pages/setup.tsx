import { CommandBlock } from '@/components/command-block';
import type { LoginResponse, SetupRequest } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { AuthLayout, FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/pages/admin/shared';
import { api } from '@/lib/api';

const MIN_LENGTH = 12;
const DEFAULT_TIME_ZONE = 'Africa/Johannesburg';

function timeZones(): string[] {
  const zones =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return zones.includes(DEFAULT_TIME_ZONE) ? zones : [DEFAULT_TIME_ZONE, ...zones];
}

/** Shown once, on a brand-new install: creates the organisation and the first admin. */
export function SetupPage() {
  const queryClient = useQueryClient();
  const [zones] = useState(timeZones);
  const [form, setForm] = useState<SetupRequest>({
    code: '',
    organisationName: '',
    timeZone: DEFAULT_TIME_ZONE,
    displayName: '',
    email: '',
    password: '',
  });
  const [confirm, setConfirm] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const setup = useMutation({
    mutationFn: () => api<LoginResponse>('/setup', { method: 'POST', body: JSON.stringify(form) }),
    onSuccess: (data) => {
      queryClient.setQueryData(['setup'], { needed: false });
      // Straight on to setting up the authenticator app.
      queryClient.setQueryData(['me'], data);
    },
  });
  const field = (key: keyof SetupRequest) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  function submit(event: FormEvent) {
    event.preventDefault();
    if (form.password.length < MIN_LENGTH) {
      return setProblem(`Use at least ${MIN_LENGTH} characters for the password.`);
    }
    if (form.password !== confirm) return setProblem('The two passwords don’t match.');
    setProblem(null);
    setup.mutate();
  }

  const filled = Object.values(form).every((v) => v.trim()) && confirm;

  return (
    <AuthLayout subtitle="Set up SupportMain">
      <form onSubmit={submit} className="grid gap-2.5" noValidate>
        <p className="text-sm text-muted-foreground">
          Welcome! Create your organisation and the first admin account. You will set up an
          authenticator app straight after.
        </p>
        <div className="grid gap-2">
          <Label htmlFor="setup-code">Setup code</Label>
          <Input
            id="setup-code"
            autoComplete="off"
            autoFocus
            value={form.code}
            onChange={field('code')}
          />
          <p className="text-xs text-muted-foreground">
            The server prints it in its log. On the server, in the SupportMain folder (usually{' '}
            <code>/opt/supportmain</code>), run:
          </p>
          <CommandBlock command='docker compose logs api | grep "setup code"' />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="setup-organisation">Organisation name</Label>
          <Input
            id="setup-organisation"
            value={form.organisationName}
            onChange={field('organisationName')}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="setup-time-zone">Time zone</Label>
          <Select id="setup-time-zone" value={form.timeZone} onChange={field('timeZone')}>
            {zones.map((z) => (
              <option key={z} value={z}>
                {z.replace(/_/g, ' ')}
              </option>
            ))}
          </Select>
          <p className="text-xs text-muted-foreground">Used for business hours and SLA timers.</p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="setup-name">Your name</Label>
          <Input
            id="setup-name"
            autoComplete="name"
            value={form.displayName}
            onChange={field('displayName')}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="setup-email">Your email address</Label>
          <Input
            id="setup-email"
            type="email"
            autoComplete="username"
            value={form.email}
            onChange={field('email')}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="setup-password">Password</Label>
          <Input
            id="setup-password"
            type="password"
            autoComplete="new-password"
            value={form.password}
            onChange={field('password')}
          />
          <p className="text-xs text-muted-foreground">At least {MIN_LENGTH} characters.</p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="setup-confirm">Type it again</Label>
          <Input
            id="setup-confirm"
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
          <FormError error={setup.error} />
        )}
        <Button type="submit" disabled={setup.isPending || !filled}>
          {setup.isPending ? 'Setting up…' : 'Create organisation'}
        </Button>
      </form>
    </AuthLayout>
  );
}
