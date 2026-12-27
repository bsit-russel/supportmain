import { useUnsavedGuard } from '@/lib/unsaved';
import type {
  DnsProvider,
  TlsMode,
  UpdateWizardSiteRequest,
  WizardCheckResult,
  WizardHostCheck,
  WizardView,
} from '@supportmain/shared';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { CodeBlock } from './code-block';
import { SaveBar } from '@/components/save-bar';
import { useWizardMutation, useSetStep } from './use-wizard';

const MODES: { id: TlsMode; label: string; help: string }[] = [
  {
    id: 'dns',
    label: 'Automatic certificates through a DNS challenge (recommended)',
    help: 'Free, trusted certificates from Let’s Encrypt, renewed by itself. The server does not need to be reachable from the internet: it proves it owns the name by adding a temporary DNS record. Works for a private network with a real domain name.',
  },
  {
    id: 'acme',
    label: 'Automatic certificates over the internet',
    help: 'Free, trusted certificates from Let’s Encrypt. The three names must point at this server in public DNS, and ports 80 and 443 must be open to the internet.',
  },
  {
    id: 'custom',
    label: 'My own certificate',
    help: 'Upload a certificate you bought or made yourself. It must cover all three addresses (or be a wildcard). You renew it yourself before it expires.',
  },
  {
    id: 'internal',
    label: 'Self-signed (testing only)',
    help: 'The server makes its own certificates. Browsers show a warning. Use this only while testing on a private network.',
  },
];

/** Step 1: the three addresses, how certificates are made, and applying it to the web server. */
export function SiteStep({
  view,
  standalone = false,
}: {
  view: WizardView;
  /** Shown as its own Admin section rather than as a wizard step. */
  standalone?: boolean;
}) {
  const site = view.site;
  const [desk, setDesk] = useState(site.deskHost);
  const [portal, setPortal] = useState(site.portalHost);
  const [kb, setKb] = useState(site.kbHost);
  const [mode, setMode] = useState<TlsMode>(site.tlsMode);
  const [provider] = useState<DnsProvider>(site.dnsProvider ?? 'cloudflare');
  const [token, setToken] = useState('');
  const [cert, setCert] = useState('');
  const [key, setKey] = useState('');
  const [checks, setChecks] = useState<WizardHostCheck[] | null>(null);
  const [applied, setApplied] = useState<WizardCheckResult | null>(null);
  const [confirming, setConfirming] = useState(false);
  const setStep = useSetStep();

  const body = (): UpdateWizardSiteRequest => ({
    deskHost: desk.trim().toLowerCase(),
    portalHost: portal.trim().toLowerCase(),
    kbHost: kb.trim().toLowerCase(),
    tlsMode: mode,
    dnsProvider: mode === 'dns' ? provider : null,
    ...(token.trim() ? { dnsToken: token.trim() } : {}),
  });
  const dirty =
    desk !== site.deskHost ||
    portal !== site.portalHost ||
    kb !== site.kbHost ||
    mode !== site.tlsMode ||
    token.trim() !== '';
  useUnsavedGuard(dirty);
  const save = useWizardMutation(
    () => api<WizardView>('/setup-wizard/site', { method: 'PUT', body: JSON.stringify(body()) }),
    () => {
      setToken('');
      setApplied(null);
    },
  );
  const undo = () => {
    setDesk(site.deskHost);
    setPortal(site.portalHost);
    setKb(site.kbHost);
    setMode(site.tlsMode);
    setToken('');
  };
  const upload = useWizardMutation(
    () =>
      api<WizardView>('/setup-wizard/site/certificate', {
        method: 'POST',
        body: JSON.stringify({ certificate: cert, privateKey: key }),
      }),
    () => {
      setCert('');
      setKey('');
    },
  );
  const check = useMutation({
    mutationFn: () => api<WizardHostCheck[]>('/setup-wizard/site/check', { method: 'POST' }),
    onSuccess: setChecks,
  });
  const apply = useWizardMutation(
    async () => {
      const result = await api<WizardCheckResult>('/setup-wizard/site/apply', { method: 'POST' });
      setApplied(result);
      if (result.ok)
        await api('/setup-wizard/steps/site', {
          method: 'PUT',
          body: JSON.stringify({ state: 'done' }),
        });
      return api<WizardView>('/setup-wizard');
    },
    () => setConfirming(false),
  );

  const addressChanged = site.deskHost !== window.location.hostname;
  const lockoutRisk = true;

  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        These are the three web addresses SupportMain answers on. Each needs a DNS record pointing
        at this server (for a private network, an internal DNS record is fine). Use full names
        without <code>https://</code>, for example <code>desk.example.com</code>.
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="grid gap-1 text-sm">
          Agent desk (this site)
          <Input value={desk} onChange={(e) => setDesk(e.target.value)} autoComplete="off" />
        </label>
        <label className="grid gap-1 text-sm">
          Customer portal
          <Input value={portal} onChange={(e) => setPortal(e.target.value)} autoComplete="off" />
        </label>
        <label className="grid gap-1 text-sm">
          Knowledge base
          <Input value={kb} onChange={(e) => setKb(e.target.value)} autoComplete="off" />
        </label>
      </div>

      <fieldset className="grid gap-2 rounded-lg border p-2.5">
        <legend className="px-1 text-sm font-medium">Certificates</legend>
        {MODES.map((m) => (
          <label key={m.id} className="grid gap-0.5 text-sm">
            <span className="flex items-center gap-2">
              <input
                type="radio"
                name="tls-mode"
                checked={mode === m.id}
                onChange={() => setMode(m.id)}
              />
              {m.label}
            </span>
            <span className="pl-6 text-xs text-muted-foreground">{m.help}</span>
          </label>
        ))}

        {mode === 'dns' && (
          <div className="grid gap-2 rounded-md border bg-muted/30 p-2">
            <label className="grid max-w-xs gap-1 text-sm">
              DNS provider
              <Select value={provider} disabled>
                <option value="cloudflare">Cloudflare</option>
              </Select>
              <span className="text-xs text-muted-foreground">
                Other providers (including your own DNS server) can be added later.
              </span>
            </label>
            <label className="grid max-w-md gap-1 text-sm">
              Cloudflare API token
              <Input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="off"
                placeholder={
                  site.hasDnsToken ? 'A token is saved (type a new one to replace it)' : ''
                }
              />
            </label>
            <details className="text-sm">
              <summary className="cursor-pointer">How to make the Cloudflare token</summary>
              <ol className="mt-1 list-decimal space-y-1 pl-5">
                <li>
                  Sign in at <code>dash.cloudflare.com</code> and open <b>My Profile</b> (top right)
                  &gt; <b>API Tokens</b>.
                </li>
                <li>
                  Click <b>Create Token</b>, then <b>Use template</b> next to <b>Edit zone DNS</b>.
                </li>
                <li>
                  Under <b>Zone Resources</b>, choose <b>Include</b> &gt; <b>Specific zone</b> and
                  pick your domain. Leave everything else as it is.
                </li>
                <li>
                  Click <b>Continue to summary</b>, then <b>Create Token</b>. Copy the token now (it
                  is shown only once) and paste it above.
                </li>
              </ol>
              <p className="mt-1 text-xs text-muted-foreground">
                The token can only edit DNS records of that one domain. It is stored encrypted and
                is never shown again.
              </p>
            </details>
          </div>
        )}

        {mode === 'custom' && (
          <div className="grid gap-2 rounded-md border bg-muted/30 p-2">
            {site.certificate ? (
              <p className="text-sm" role="status">
                Certificate saved: {site.certificate.names.join(', ') || site.certificate.subject},
                valid until {new Date(site.certificate.validTo).toLocaleDateString()}. Paste another
                below to replace it.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">No certificate uploaded yet.</p>
            )}
            <label className="grid gap-1 text-sm">
              Certificate (PEM, with any intermediate certificates)
              <textarea
                className="h-24 rounded-md border bg-card p-2 font-mono text-xs"
                value={cert}
                onChange={(e) => setCert(e.target.value)}
                placeholder="-----BEGIN CERTIFICATE-----"
                spellCheck={false}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Private key (PEM, not password protected)
              <textarea
                className="h-24 rounded-md border bg-card p-2 font-mono text-xs"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="-----BEGIN PRIVATE KEY-----"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <div>
              <Button
                variant="outline"
                disabled={!cert.trim() || !key.trim() || upload.isPending}
                onClick={() => upload.mutate(undefined)}
              >
                Check and store certificate
              </Button>
            </div>
            <FormError error={upload.error} />
          </div>
        )}
      </fieldset>

      <div className="flex flex-wrap items-center gap-2">
        {!standalone && (
          <Button variant="save" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        )}
        <Button variant="outline" disabled={check.isPending} onClick={() => check.mutate()}>
          Check DNS
        </Button>
        <Button
          variant="outline"
          disabled={dirty || apply.isPending || !site.canApply}
          onClick={() => setConfirming(true)}
        >
          Apply to the web server
        </Button>
        {dirty && <span className="text-sm text-muted-foreground">Save before applying.</span>}
      </div>
      {standalone && (
        <SaveBar
          // Nothing saved yet: the fields show the server's own defaults, which still need saving.
          dirty={dirty || (!site.pendingApply && !site.appliedAt)}
          pending={save.isPending}
          saved={save.isSuccess}
          onSave={() => save.mutate(undefined)}
          onUndo={undo}
        />
      )}
      <FormError error={save.error ?? check.error ?? apply.error} />

      {checks && (
        <ul className="grid gap-1 text-sm" aria-label="DNS check">
          {checks.map((c) => (
            <li key={c.host} className={c.ok ? '' : 'text-destructive'}>
              <b>{c.host}</b>: {c.message}
            </li>
          ))}
        </ul>
      )}
      {site.lastError && (
        <p role="alert" className="text-sm text-destructive">
          The web server did not accept the last attempt: {site.lastError}
        </p>
      )}
      {applied?.ok && (
        <p role="status" className="text-sm">
          {applied.message}{' '}
          {addressChanged && (
            <>
              The desk address changed, so open <b>https://{site.deskHost}</b> to continue.
            </>
          )}
        </p>
      )}
      {!site.pendingApply && site.appliedAt && !applied && (
        <p className="text-sm text-muted-foreground">
          Applied on {new Date(site.appliedAt).toLocaleString()}.
        </p>
      )}

      {!site.canApply && (
        <div className="grid gap-1 rounded-md border p-2 text-sm">
          <p>
            This server is not connected to its web server for changes, so apply the settings by
            hand: put these lines in <code>.env</code> on the server and run{' '}
            <code>docker compose up -d</code>.
          </p>
          <CodeBlock
            text={`DESK_HOST=${site.deskHost}\nPORTAL_HOST=${site.portalHost}\nKB_HOST=${site.kbHost}\nCADDY_TLS_MODE=${site.tlsMode === 'internal' ? 'internal' : 'acme'}`}
          />
        </div>
      )}

      {!standalone && (
        <div className="flex flex-wrap gap-2 text-sm">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setStep.mutate({ step: 'site', state: 'done' })}
          >
            Mark this step done
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setStep.mutate({ step: 'site', state: 'skipped' })}
          >
            Skip for now
          </Button>
        </div>
      )}

      {confirming && (
        <Dialog title="Apply to the web server?" onClose={() => setConfirming(false)}>
          <div className="grid gap-2 text-sm">
            <p>
              This replaces the web server’s address and certificate settings straight away. If it
              is refused, nothing changes.
            </p>
            {lockoutRisk && (
              <p className="rounded-md border border-amber-500/60 p-2">
                Certificates are requested from Let’s Encrypt as soon as you apply. If the DNS
                records or the token are wrong, browsers will show a certificate error until you fix
                it. To go back, run on the server:{' '}
                <code>docker compose exec caddy rm /config/caddy/autosave.json</code> and{' '}
                <code>docker compose restart caddy</code>.
              </p>
            )}
            {desk !== window.location.hostname && (
              <p>
                The desk address changes to <b>{desk}</b>. You will need to open that address
                afterwards (and sign in again).
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button disabled={apply.isPending} onClick={() => apply.mutate(undefined)}>
                {apply.isPending ? 'Applying…' : 'Apply now'}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
