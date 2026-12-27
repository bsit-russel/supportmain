import type {
  GenericDomainsView,
  MailBlockView,
  MailCheckResult,
  MailSettingsView,
  TicketTypeView,
  UpdateMailSettingsRequest,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { CollapsibleSection } from '@/components/collapsible-section';
import { PlusLabel } from '@/components/plus-label';
import { SaveBar } from '@/components/save-bar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { fontStackFor, REPLY_FONT_KEY } from '@/lib/reply-font';
import { CannedResponses } from '@/pages/canned/page';
import { ReplyFonts } from './mail-fonts';
import { SignatureEditor } from './mail-signature';
import { timeAgo } from '@/lib/devices';

const PATH = '/mail/settings';
const KEY = ['mail-settings'];

export type Draft = UpdateMailSettingsRequest;
export const toDraft = (view: MailSettingsView): Draft => ({
  enabled: view.enabled,
  mailboxAddress: view.mailboxAddress,
  defaultTypeId: view.defaultTypeId,
  // The signature is edited from the organogram now (Settings, Admin, Teams), so it is not sent.
  replyFontId: view.replyFontId,
  autoReply: view.autoReply,
  closingNotes: view.closingNotes,
});

/**
 * Admin, Mail: the support mailbox and how email is handled. Nothing is read or sent until a
 * super admin gives the mailbox address here and switches email on (the same step the
 * first-run set-up points to). No address is built into the software.
 */
export function MailTab({ limited = false }: { limited?: boolean }) {
  // Someone who only manages shared canned responses sees just that section.
  return limited ? <CannedSection /> : <MailSettings />;
}

function CannedSection() {
  return (
    <div className="rounded-lg border p-2.5">
      <CollapsibleSection id="mail-canned" title="Canned responses" defaultOpen>
        <CannedResponses scope="shared" />
      </CollapsibleSection>
    </div>
  );
}

function MailSettings() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: KEY, queryFn: () => api<MailSettingsView>(PATH) });
  const types = useQuery({
    queryKey: ['ticket-types'],
    queryFn: () => api<TicketTypeView[]>('/ticket-types'),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [checked, setChecked] = useState<MailCheckResult | null>(null);
  const save = useMutation({
    mutationFn: (body: Draft) =>
      api<MailSettingsView>(PATH, { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: (saved) => {
      queryClient.setQueryData(KEY, saved);
      void queryClient.invalidateQueries({ queryKey: REPLY_FONT_KEY });
      setDraft(null);
      setChecked(null);
    },
  });
  const check = useMutation({
    mutationFn: () => api<MailCheckResult>('/mail/check', { method: 'POST' }),
    onSuccess: setChecked,
  });
  if (!settings.data) return settings.error ? <FormError error={settings.error} /> : null;
  const view = settings.data;
  const value = draft ?? toDraft(view);
  const set = (patch: Partial<Draft>) => setDraft({ ...value, ...patch });
  const setAuto = (patch: Partial<Draft['autoReply']>) =>
    set({ autoReply: { ...value.autoReply, ...patch } });
  const notesValue = value.closingNotes ?? view.closingNotes;
  const setNotes = (patch: Partial<typeof notesValue>) =>
    set({ closingNotes: { ...notesValue, ...patch } });
  const setNoResponse = (patch: Partial<typeof notesValue.noResponse>) =>
    setNotes({ noResponse: { ...notesValue.noResponse, ...patch } });
  const noResponseIncomplete =
    notesValue.noResponse.enabled &&
    (!notesValue.noResponse.subject.trim() || !notesValue.noResponse.body.trim());
  const needsAddress = value.enabled && !value.mailboxAddress?.trim();
  const autoIncomplete =
    value.autoReply.enabled && (!value.autoReply.subject.trim() || !value.autoReply.body.trim());
  const setUp = view.enabled && view.mailboxAddress;
  const chosenFont = view.fonts.find((f) => f.id === value.replyFontId);
  const replyStack = chosenFont ? fontStackFor(chosenFont.name, chosenFont.style) : undefined;

  return (
    <div className="grid gap-2.5">
      <p className="text-sm text-muted-foreground">
        Email to ticket: SupportMain reads the support mailbox every 30 seconds and turns each new
        email into a ticket, and sends your replies from the same mailbox. Nothing is read or sent
        until you fill this in and switch it on. The provider (
        {view.provider === 'google' ? 'Google Workspace' : 'Microsoft 365'}) is chosen in Admin, SSO
        Provider; set-up steps are in docs/entra-setup.md and docs/google-workspace-setup.md.
      </p>
      {!view.serverConfigured && (
        <p role="alert" className="rounded-md border border-destructive/50 p-2 text-sm">
          {view.provider === 'google'
            ? 'Google Workspace is not connected yet, so email cannot be switched on. Enter the app details and click Connect in Admin, SSO Provider.'
            : 'The server does not have its Microsoft 365 app details yet (MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET in its settings file), so email cannot be switched on. See docs/entra-setup.md.'}
        </p>
      )}
      <div className="grid gap-2 rounded-lg border p-2.5">
        <h2 className="font-medium">Support mailbox</h2>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value.enabled}
            onChange={(e) => set({ enabled: e.target.checked })}
          />
          Email to ticket is on
        </label>
        <label className="grid max-w-md gap-1 text-sm">
          Shared mailbox address
          <Input
            type="email"
            value={value.mailboxAddress ?? ''}
            onChange={(e) => set({ mailboxAddress: e.target.value || null })}
            placeholder="the mailbox customers write to"
            autoComplete="off"
          />
        </label>
        <label className="grid max-w-md gap-1 text-sm">
          Type given to tickets made from email
          <Select
            value={value.defaultTypeId ?? ''}
            onChange={(e) => set({ defaultTypeId: e.target.value || null })}
          >
            <option value="">Service request (default)</option>
            {types.data
              ?.filter((t) => !t.project)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </Select>
        </label>
        <p className="text-xs text-muted-foreground">
          New email becomes a service ticket with Medium priority in the Unassigned pool. Senders
          whose email domain is not a known customer still get a ticket; they are listed under
          “Unknown senders” so someone can create their customer profile.
        </p>
        {setUp && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Button
              variant="outline"
              disabled={check.isPending || draft !== null}
              onClick={() => check.mutate()}
            >
              Test connection
            </Button>
            {checked && (
              <span role="status" className={checked.ok ? '' : 'text-destructive'}>
                {checked.message}
              </span>
            )}
            <span className="text-muted-foreground">
              {view.status.failingSince
                ? `Not working since ${timeAgo(view.status.failingSince)}: ${view.status.lastError ?? ''}`
                : view.status.lastCheckedAt
                  ? `Last checked ${timeAgo(view.status.lastCheckedAt)}`
                  : 'Not checked yet'}
            </span>
          </div>
        )}
      </div>
      <div className="rounded-lg border p-2.5">
        <CollapsibleSection id="mail-fonts" title="Reply fonts">
          <ReplyFonts
            fonts={view.fonts}
            chosen={value.replyFontId ?? null}
            onChoose={(replyFontId) => set({ replyFontId })}
          />
        </CollapsibleSection>
      </div>
      <div className="rounded-lg border p-2.5">
        <CollapsibleSection id="mail-autoreply" title="Automatic reply to new tickets">
          <p className="text-sm text-muted-foreground">
            Sent once, when a new ticket is created from an email (never for replies, and never to
            automatic mail). It tells the customer their ticket number and counts as the ticket’s
            first response. Use {view.placeholders.map((p) => `{{${p}}}`).join(', ')} where you want
            the ticket number, the customer’s name or the subject. Because no agent has written this
            message, {'{{agent}}'} reads “The support team”; type your own sign-off instead if you
            prefer.
          </p>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={value.autoReply.enabled}
              onChange={(e) => setAuto({ enabled: e.target.checked })}
            />
            Send the automatic reply
          </label>
          <label className="grid gap-1 text-sm">
            Subject
            <Input
              value={value.autoReply.subject}
              maxLength={200}
              onChange={(e) => setAuto({ subject: e.target.value })}
            />
          </label>
          <SignatureEditor
            label="Message"
            value={value.autoReply.body || null}
            onChange={(html) => setAuto({ body: html ?? '' })}
            fontFamily={replyStack}
            help="Paste your support signature or any formatted text here, or use Source to import HTML. The message is sent in the reply font."
          />
          {autoIncomplete && (
            <p role="alert" className="text-sm text-destructive">
              Write the subject and the message, or switch the automatic reply off.
            </p>
          )}
        </CollapsibleSection>
      </div>
      <div className="rounded-lg border p-2.5">
        <CollapsibleSection id="mail-closing" title="Closing notes">
          <p className="text-sm text-muted-foreground">
            Resolved and closed: when an agent ticks “This reply resolves the ticket”, the empty
            reply box is filled with this note so they can check and edit it before sending. Closed
            - No Response: sent to the customer automatically when a ticket is closed that way.
            Placeholders: {view.closingPlaceholders.map((p) => `{{${p}}}`).join(', ')}. The sender’s
            signature follows the usual order (person, team, department, organisation) for the
            Resolved note; the automatic note is signed “The support team” unless you write your own
            sign-off.
          </p>
          <label className="grid max-w-2xl gap-1 text-sm">
            Review or feedback link (used where a note says {'{{feedback_link}}'})
            <Input
              value={value.closingNotes?.feedbackUrl ?? ''}
              maxLength={500}
              placeholder="https://…"
              onChange={(e) => setNotes({ feedbackUrl: e.target.value })}
            />
          </label>
          <label className="grid gap-1 text-sm">
            Resolved and closed (a note put in the reply box, as plain text)
            <textarea
              rows={6}
              value={value.closingNotes?.resolved ?? ''}
              maxLength={20000}
              onChange={(e) => setNotes({ resolved: e.target.value })}
              className="field-surface field-focus w-full rounded-md border bg-background px-2 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={value.closingNotes?.noResponse.enabled ?? false}
              onChange={(e) => setNoResponse({ enabled: e.target.checked })}
            />
            Send the Closed - No Response note automatically
          </label>
          <label className="grid gap-1 text-sm">
            Subject
            <Input
              value={value.closingNotes?.noResponse.subject ?? ''}
              maxLength={200}
              onChange={(e) => setNoResponse({ subject: e.target.value })}
            />
          </label>
          <SignatureEditor
            label="Closed - No Response message"
            value={value.closingNotes?.noResponse.body || null}
            onChange={(html) => setNoResponse({ body: html ?? '' })}
            fontFamily={replyStack}
            help="Paste formatted text here, or use Source to import HTML. The message is sent in the reply font."
          />
          {noResponseIncomplete && (
            <p role="alert" className="text-sm text-destructive">
              Write the subject and the message, or switch the automatic note off.
            </p>
          )}
        </CollapsibleSection>
      </div>
      <FormError error={save.error} />
      <BlockedSenders blocks={view.blocks} />
      <WebmailDomains />
      <CannedSection />
      <SaveBar
        dirty={!!draft}
        pending={save.isPending}
        saved={save.isSuccess}
        disabled={needsAddress || autoIncomplete || noResponseIncomplete}
        onSave={() => draft && save.mutate(draft)}
        onUndo={() => setDraft(null)}
        note={
          needsAddress ? (
            <span className="text-sm text-destructive">Enter the mailbox address first.</span>
          ) : undefined
        }
      />
    </div>
  );
}

/** Senders (or whole domains) that create no tickets. Saved straight away. */
function BlockedSenders({ blocks }: { blocks: MailBlockView[] }) {
  const queryClient = useQueryClient();
  const [pattern, setPattern] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: KEY });
  const add = useMutation({
    mutationFn: () =>
      api<MailBlockView>('/mail/blocks', { method: 'POST', body: JSON.stringify({ pattern }) }),
    onSuccess: () => {
      setPattern('');
      return refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/mail/blocks/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  return (
    <div className="grid gap-2 rounded-lg border p-2.5">
      <h2 className="font-medium">Blocked senders</h2>
      <p className="text-sm text-muted-foreground">
        Email from these addresses or domains creates no tickets. “Mark as spam” on a ticket adds
        its sender here.
      </p>
      <form
        className="flex max-w-md items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (pattern.trim()) add.mutate();
        }}
      >
        <Input
          aria-label="Address or domain to block"
          value={pattern}
          onChange={(e) => setPattern(e.target.value)}
          placeholder="name@example.com or example.com"
        />
        <Button type="submit" variant="outline" disabled={!pattern.trim() || add.isPending}>
          <PlusLabel>Block</PlusLabel>
        </Button>
      </form>
      <FormError error={add.error ?? remove.error} />
      {blocks.length === 0 ? (
        <p className="text-sm text-muted-foreground">No one is blocked.</p>
      ) : (
        <ul className="grid max-w-md gap-1 text-sm">
          {blocks.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-2 border-b py-1">
              <span>
                {b.pattern}
                {b.reason && <span className="text-muted-foreground"> · {b.reason}</span>}
              </span>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Unblock ${b.pattern}`}
                onClick={() => remove.mutate(b.id)}
              >
                <Trash2 className="size-4" aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Webmail domains (gmail.com and so on) that can never be given to one customer: a freelancer
 * on Gmail is added as a contact by their own address instead. Built in, and changed here for
 * new ones. Saved straight away, like Blocked senders.
 */
function WebmailDomains() {
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const list = useQuery({
    queryKey: ['generic-domains'],
    queryFn: () => api<GenericDomainsView>('/mail/generic-domains'),
  });
  const change = useMutation({
    mutationFn: (body: { add?: string[]; remove?: string[] }) =>
      api<GenericDomainsView>('/mail/generic-domains', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(['generic-domains'], data);
      setText('');
    },
  });
  const typed = text.trim().toLowerCase().replace(/^@/, '');
  const shown = (list.data?.domains ?? []).filter((d) => d.includes(typed));
  return (
    <div className="grid gap-2 rounded-lg border p-2.5">
      <h2 className="font-medium">Webmail domains</h2>
      <p className="text-sm text-muted-foreground">
        Domains anyone can sign up to, such as gmail.com. They can’t be given to one customer, and
        “Create customer” offers no domain choice for them. Type to filter the list, or press + to
        add a domain that is missing.
      </p>
      <form
        className="flex max-w-md items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed) change.mutate({ add: [typed] });
        }}
      >
        <Input
          aria-label="Webmail domain"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="example.com"
        />
        <Button
          type="submit"
          variant="outline"
          disabled={!typed || change.isPending || (list.data?.domains ?? []).includes(typed)}
        >
          <PlusLabel>Domain</PlusLabel>
        </Button>
      </form>
      <FormError error={change.error ?? list.error} />
      <ul className="grid max-h-64 max-w-md gap-1 overflow-auto text-sm">
        {shown.map((d) => (
          <li key={d} className="flex items-center justify-between gap-2 border-b py-1">
            <span>
              {d}
              {list.data?.builtIn.includes(d) && (
                <span className="text-muted-foreground"> · built in</span>
              )}
            </span>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Remove ${d} from the list`}
              disabled={change.isPending}
              onClick={() => change.mutate({ remove: [d] })}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          </li>
        ))}
        {list.data && shown.length === 0 && (
          <li className="py-1 text-muted-foreground">No domain matches.</li>
        )}
      </ul>
    </div>
  );
}
