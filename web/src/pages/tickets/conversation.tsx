import { PlusLabel } from '@/components/plus-label';
import type {
  AgentOption,
  MeResponse,
  MessageView,
  TicketView,
  TimeCheckResult,
  TimeEntryRequest,
  TicketPage,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { Lock, Paperclip } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { api, inBackground } from '@/lib/api';
import { fillPlaceholders } from '@/lib/canned';
import { CannedResponses } from '@/pages/canned/page';
import { emailSubject } from '@/lib/email-subject';
import { AddressChips } from './address-chips';
import { CannedPicker } from './canned-picker';
import { MentionBox, stillMentioned } from './mention-box';
import { describeCheck, TimeStrip, useTimeLog } from './time-strip';
import { timeAgo } from '@/lib/devices';
import { useReplyFont } from '@/lib/reply-font';
import { hasRemoteImages, SafeHtml } from '@/components/safe-html';
import { navigate } from '@/lib/navigation';
import { setReplying } from '@/lib/realtime';
import { useShortcut } from '@/lib/shortcuts';
import { referenceLabel } from '@/lib/reference';
import { cn } from '@/lib/utils';
import { AttachmentPreviewDialog } from './attachment-preview';

const TEXTAREA =
  'w-full rounded-md border border-input bg-card px-2 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50';

const when = new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The note's text, with each mentioned person's "@name" highlighted. */
function WithMentions({ body, mentions }: { body: string; mentions: MessageView['mentions'] }) {
  if (!mentions?.length) return <>{body}</>;
  const names = mentions
    .map((m) => `@${m.displayName}`)
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = body.split(new RegExp(`(${names.join('|')})`));
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <span
            key={i}
            className="rounded bg-sky-100 px-0.5 font-medium text-sky-900 dark:bg-sky-900/40 dark:text-sky-100"
          >
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

function Message({ ticket, message }: { ticket: TicketView; message: MessageView }) {
  // Customer emails show with their own formatting. Web pictures load by default for known
  // customers; for unknown senders they stay blocked until asked for.
  const [plain, setPlain] = useState(false);
  const [previewing, setPreviewing] = useState<MessageView['attachments'][number] | null>(null);
  const [asked, setAsked] = useState(false);
  // By who wrote it, not by the ticket: a third party's pictures on a known customer's ticket
  // stay hidden until asked for.
  const images = asked || (message.author.type === 'requester' && message.author.known === true);
  const note = message.kind === 'note';
  const projectNote = note && ticket.kind === 'project';
  const author =
    message.author.type === 'agent'
      ? message.author.displayName
      : (message.author.displayName ?? message.author.email);
  return (
    <li
      id={`message-${message.id}`}
      className={cn(
        'grid min-w-0 gap-2 rounded-md border p-2 transition-shadow duration-500',
        note &&
          !projectNote &&
          'border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40',
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span>
          <strong className="font-medium">{author}</strong>
          <span className="text-muted-foreground">
            {note ? (
              <>
                {' '}
                ·{' '}
                {projectNote ? (
                  'Project note'
                ) : (
                  <>
                    <Lock className="inline size-3" /> Internal note
                  </>
                )}
              </>
            ) : message.author.type === 'requester' ? (
              ' · Customer'
            ) : (
              ' · Public reply'
            )}
            {message.isResolution && ' · Resolution'}
            {message.mergedFrom && ` · Merged from ${referenceLabel(message.mergedFrom)}`}
          </span>
        </span>
        <span
          className="text-xs text-muted-foreground"
          title={when.format(new Date(message.createdAt))}
        >
          {timeAgo(message.createdAt)}
        </span>
      </div>
      {message.bodyHtml && !plain ? (
        <div className="grid gap-1">
          <SafeHtml html={message.bodyHtml} allowImages={images} title={`Email from ${author}`} />
          <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
            {hasRemoteImages(message.bodyHtml) && !images && (
              <button type="button" className="underline" onClick={() => setAsked(true)}>
                Show pictures from the web (the sender can tell the email was opened)
              </button>
            )}
            <button type="button" className="underline" onClick={() => setPlain(true)}>
              Show as plain text
            </button>
          </div>
        </div>
      ) : (
        message.body && (
          <div className="grid gap-1">
            <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
              <WithMentions body={message.body} mentions={message.mentions} />
            </p>
            {message.bodyHtml && (
              <button
                type="button"
                className="justify-self-start text-xs text-muted-foreground underline"
                onClick={() => setPlain(false)}
              >
                Show with formatting
              </button>
            )}
          </div>
        )
      )}
      {message.attachments.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {message.attachments.map((a) => (
            <li key={a.id}>
              {a.removed ? (
                <span className="inline-flex items-center gap-1 rounded border border-destructive/50 px-2 py-1 text-xs text-destructive">
                  <Paperclip className="size-3" />
                  {a.fileName} (removed: a virus was found)
                </span>
              ) : a.scanning ? (
                <span
                  className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs text-muted-foreground"
                  title="The virus scan has not finished. It can be downloaded once it passes."
                >
                  <Paperclip className="size-3" />
                  {a.fileName} ({size(a.sizeBytes)}) · being scanned for viruses
                </span>
              ) : a.preview ? (
                <button
                  type="button"
                  title="Preview"
                  onClick={() => setPreviewing(a)}
                  className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs hover:bg-accent"
                >
                  <Paperclip className="size-3" />
                  {a.fileName} <span className="text-muted-foreground">({size(a.sizeBytes)})</span>
                </button>
              ) : (
                <a
                  href={`/api/tickets/${ticket.reference}/attachments/${a.id}`}
                  className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs hover:bg-accent"
                >
                  <Paperclip className="size-3" />
                  {a.fileName} <span className="text-muted-foreground">({size(a.sizeBytes)})</span>
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {previewing && (
        <AttachmentPreviewDialog
          file={previewing}
          src={`/api/tickets/${ticket.reference}/attachments/${previewing.id}/preview`}
          downloadHref={`/api/tickets/${ticket.reference}/attachments/${previewing.id}`}
          onClose={() => setPreviewing(null)}
        />
      )}
    </li>
  );
}

/**
 * The conversation, newest first, with the box for a public reply or an internal note. On a
 * wide screen they sit side by side like a mail program: messages on the left, the new reply
 * on the right. On a narrower one the reply box comes first.
 */
/** Tells the server what has been seen, and takes the bold off the ticket in the lists. */
function useMarkRead(ticket: TicketView, messages: MessageView[] | undefined) {
  const queryClient = useQueryClient();
  // The server sends them oldest first.
  const newest = messages?.at(-1)?.id;
  useEffect(() => {
    if (!newest) return;
    // Only the list queries: a ticket's own queries have its reference as the second part.
    const lists = {
      queryKey: ['tickets'],
      predicate: (q: { queryKey: readonly unknown[] }) => typeof q.queryKey[1] === 'object',
    };
    const send = () => {
      // In a hidden tab nobody has seen it yet.
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', send);
      // It can follow a live update, so it must not count as activity for the idle sign-out.
      void inBackground(async () => {
        await api(`/tickets/${ticket.reference}/read`, {
          method: 'POST',
          body: JSON.stringify({ messageId: newest }),
        });
        // A list already on its way could bring the bold back.
        await queryClient.cancelQueries(lists);
        queryClient.setQueriesData<InfiniteData<TicketPage>>(
          lists,
          (data) =>
            data && {
              ...data,
              pages: data.pages.map((p) => ({
                ...p,
                tickets: p.tickets.map((t) => (t.id === ticket.id ? { ...t, unread: false } : t)),
              })),
            },
        );
        await queryClient.invalidateQueries(lists);
      });
    };
    document.addEventListener('visibilitychange', send);
    send();
    return () => document.removeEventListener('visibilitychange', send);
  }, [newest, ticket.id, ticket.reference, queryClient]);
}

export function Conversation({
  ticket,
  readOnly = false,
  markRead = true,
}: {
  ticket: TicketView;
  /** Viewing another team's ticket: messages show, but there's no reply box. */
  readOnly?: boolean;
  /** Off where the conversation shows without the person having chosen the ticket. */
  markRead?: boolean;
}) {
  const queryClient = useQueryClient();
  const messages = useQuery({
    queryKey: ['tickets', ticket.reference, 'messages'],
    queryFn: () => api<MessageView[]>(`/tickets/${ticket.reference}/messages`),
  });
  useMarkRead(ticket, markRead ? messages.data : undefined);
  // A project ticket takes project notes only: no public reply, nothing is mailed.
  const project = ticket.kind === 'project';
  const [kind, setKind] = useState<'reply' | 'note'>(project ? 'note' : 'reply');
  const [managing, setManaging] = useState(false);
  // Cc is the ticket's copied list. Only the changes are saved, with the reply, after a yes.
  // A new Cc list is only saved after a yes (the question shows when Send is pressed).
  const [askCc, setAskCc] = useState(false);
  const [ccDraft, setCcDraft] = useState('');
  const [ccAdded, setCcAdded] = useState<string[]>([]);
  const [ccRemoved, setCcRemoved] = useState<string[]>([]);
  const baseCc = ticket.cc.map((c) => c.email.toLowerCase());
  const copied = [...baseCc.filter((a) => !ccRemoved.includes(a)), ...ccAdded];
  // Only the changes are sent, so people another source copies in meanwhile are never dropped.
  const editCc = (next: string[]) => {
    let added = ccAdded;
    let removed = ccRemoved;
    for (const a of next.filter((x) => !copied.includes(x))) {
      if (removed.includes(a)) removed = removed.filter((x) => x !== a);
      else added = [...added, a];
    }
    for (const a of copied.filter((x) => !next.includes(x))) {
      if (added.includes(a)) added = added.filter((x) => x !== a);
      else removed = [...removed, a];
    }
    setCcAdded(added);
    setCcRemoved(removed);
    setAskCc(false);
  };
  const ccChanged = ccAdded.length > 0 || ccRemoved.length > 0;
  // Cc belongs to the ticket, so it can be edited on any service ticket with a customer.
  const canCc = kind === 'reply' && ticket.kind === 'service' && !!ticket.requester?.email;
  const blocked = ticket.requester?.email
    ? { [ticket.requester.email.toLowerCase()]: 'is the customer, who already gets the reply' }
    : {};
  // Only public replies are written in the chosen reply font; notes keep the normal one.
  const { family: replyFont, emailOn } = useReplyFont();
  // Whether a public reply will also be emailed, and what to tell the agent about it.
  const willEmail =
    emailOn === undefined
      ? undefined
      : ticket.kind === 'service' && !!ticket.requester?.email && emailOn;
  const emailNotice =
    willEmail === undefined
      ? 'Replies are saved on the ticket.'
      : willEmail
        ? `This reply will also be emailed to ${ticket.requester!.email}${
            copied.length ? ' and the people copied in' : ''
          }.`
        : ticket.kind !== 'service'
          ? 'Replies on project tickets are saved on the ticket and are not emailed.'
          : !ticket.requester?.email
            ? 'This ticket has no customer email address, so the reply is saved on the ticket but not emailed.'
            : 'Email is not switched on, so this reply is saved on the ticket but not emailed to the customer. A super admin can switch it on in Admin, Mail.';
  const [body, setBody] = useState('');
  // The signature that ends the email, shown read-only inside the reply box.
  const signature = useQuery({
    queryKey: ['reply-signature'],
    queryFn: () => api<{ html: string }>('/mail/reply-signature'),
    enabled: willEmail === true,
    staleTime: 60_000,
  });
  const [resolution, setResolution] = useState(false);
  /** Puts the organisation's "Resolved and closed" note in an empty reply box. */
  const fillClosingNote = async () => {
    try {
      const { note } = await api<{ note: string | null }>(
        `/tickets/${ticket.reference}/closing-note`,
      );
      if (note) setBody((current) => (current.trim() ? current : note));
    } catch {
      // No note is set up, or it could not be loaded: the agent just writes their own.
    }
  };
  const [mentioned, setMentioned] = useState<AgentOption[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const canWrite = ticket.status !== 'cancelled' && !readOnly;
  const time = useTimeLog(ticket.id, ticket.reference);
  const [timeError, setTimeError] = useState<string | null>(null);
  // Sending without time asks once for this message; "Send anyway" is the answer.
  const [askSkip, setAskSkip] = useState(false);
  const [checking, setChecking] = useState(false);

  // Colleagues with the ticket open see "is replying" while there is something typed.
  const typing = canWrite && body.trim().length > 0;
  useEffect(() => {
    setReplying(ticket.id, typing);
    return () => setReplying(ticket.id, false);
  }, [ticket.id, typing]);

  // Shortcuts: r writes a reply, n an internal note.
  const write = (k: 'reply' | 'note') => {
    if (!canWrite) return;
    setKind(project ? 'note' : k);
    setTimeout(() => textarea.current?.focus(), 0);
  };
  useShortcut('reply', () => write('reply'));
  useShortcut('note', () => write('note'));

  const send = useMutation({
    mutationFn: (entry: TimeEntryRequest | null) => {
      const form = new FormData();
      form.set('kind', kind);
      form.set('body', body);
      form.set('resolution', String(kind === 'reply' && resolution));
      if (canCc) {
        if (ccAdded.length) form.set('ccAdd', JSON.stringify(ccAdded));
        if (ccRemoved.length) form.set('ccRemove', JSON.stringify(ccRemoved));
      }
      if (kind === 'note') {
        form.set('mentions', JSON.stringify(stillMentioned(body, mentioned).map((p) => p.id)));
      }
      if (entry) form.set('time', JSON.stringify(entry));
      for (const f of files) form.append('files', f);
      return api<MessageView>(`/tickets/${ticket.reference}/messages`, {
        method: 'POST',
        body: form,
      });
    },
    onSuccess: async (sent) => {
      setBody('');
      setFiles([]);
      setResolution(false);
      setMentioned([]);
      setCcAdded([]);
      setCcRemoved([]);
      setAskCc(false);
      setTimeError(null);
      setAskSkip(false);
      time.reset();
      if (fileInput.current) fileInput.current.value = '';
      // A reply can change the status, so the ticket and its history reload too.
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      // A resolved ticket has nothing more to do on its page: back to the list.
      if (sent.isResolution) navigate('/tickets');
    },
  });

  /**
   * The time is checked before anything is sent, so a clash can be fixed first: nothing is
   * saved until the check passes.
   */
  /** Sends, asking first if the Cc list on the ticket is about to change. */
  const go = (entry: TimeEntryRequest | null, ccConfirmed: boolean) => {
    if (canCc && ccChanged && !ccConfirmed) setAskCc(true);
    else send.mutate(entry);
  };
  const submit = async (e: FormEvent, skip = false, ccConfirmed = false) => {
    e.preventDefault();
    setAskCc(false);
    if (canCc && ccDraft.trim()) {
      setTimeError('Finish the address in the Cc box (or clear it) before sending.');
      return;
    }
    setTimeError(null);
    if (!time.logging) {
      if (!skip) {
        setAskSkip(true);
        return;
      }
      setAskSkip(false);
      go(null, ccConfirmed);
      return;
    }
    if (!body.trim()) {
      setTimeError('Write what you did: the time is saved with your message, as its context.');
      return;
    }
    if (time.kmBad) {
      setTimeError('Enter the kilometres as a number from 0 to 2000.');
      return;
    }
    const entry = time.request();
    if (!entry) {
      setTimeError('Enter a day, a start and a duration or an end.');
      return;
    }
    setChecking(true);
    try {
      const result = await api<TimeCheckResult>(`/tickets/${ticket.reference}/time/check`, {
        method: 'POST',
        body: JSON.stringify(entry),
      });
      if (!result.ok) {
        setTimeError(describeCheck(result));
        return;
      }
      go(entry, ccConfirmed);
    } catch (error) {
      setTimeError(error instanceof Error ? error.message : 'Could not check the time.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <section
      className="grid min-w-0 content-start gap-2.5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:items-start"
      aria-label="Conversation"
    >
      {ticket.status !== 'cancelled' && !readOnly && (
        <form
          onSubmit={(e) => void submit(e)}
          className="grid gap-2 rounded-md border p-2 xl:sticky xl:top-4 xl:order-last"
        >
          {!project && (
            <div className="flex gap-1" role="tablist" aria-label="Message type">
              {(['reply', 'note'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={kind === k}
                  onClick={() => {
                    setKind(k);
                    setAskCc(false);
                  }}
                  className={cn(
                    'rounded-md px-2 py-1 text-sm',
                    kind === k
                      ? 'bg-accent font-medium text-accent-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {k === 'reply' ? 'Public reply' : 'Internal note'}
                </button>
              ))}
            </div>
          )}
          {kind === 'reply' && (
            <div className="flex flex-wrap items-center gap-2">
              <CannedPicker
                onPick={(r) => {
                  const me = queryClient.getQueryData<MeResponse | null>(['me']);
                  const text = fillPlaceholders(r.body, ticket, me?.user.displayName ?? null);
                  setBody((current) => (current.trim() ? `${current.trimEnd()}\n\n${text}` : text));
                }}
              />
              <Button type="button" variant="ghost" size="sm" onClick={() => setManaging(true)}>
                Manage my responses
              </Button>
            </div>
          )}
          {canCc && (
            <AddressChips
              label="Cc"
              value={copied}
              onChange={editCc}
              blocked={blocked}
              onDraft={setCcDraft}
            />
          )}
          {canCc && kind === 'reply' && (
            <p className="text-xs text-muted-foreground">
              Email subject:{' '}
              <span className="font-medium">{emailSubject(ticket.reference, ticket.subject)}</span>
            </p>
          )}
          {managing && (
            <Dialog title="My canned responses" onClose={() => setManaging(false)}>
              <CannedResponses scope="personal" />
            </Dialog>
          )}
          {kind === 'note' ? (
            <MentionBox
              ref={textarea}
              aria-label={project ? 'Project note' : 'Internal note'}
              placeholder={
                project
                  ? 'Write a project note… Type @ to mention a colleague.'
                  : 'Write a note only agents will see… Type @ to mention a colleague.'
              }
              rows={6}
              value={body}
              onValue={setBody}
              onMention={(p) => setMentioned((list) => [...list.filter((x) => x.id !== p.id), p])}
              className={cn(TEXTAREA, !project && 'bg-amber-50 dark:bg-amber-950/40')}
            />
          ) : (
            <div className="field-surface field-focus overflow-hidden rounded-md border border-input bg-card shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50">
              <textarea
                ref={textarea}
                aria-label="Public reply"
                placeholder="Write a reply the customer will see…"
                rows={6}
                style={replyFont ? { fontFamily: replyFont } : undefined}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                className="w-full resize-y bg-transparent px-2 py-2 text-sm outline-none"
              />
              {willEmail === true && signature.data && (
                <div
                  title="Your signature is added automatically and can't be edited here"
                  className="cursor-not-allowed border-t border-dashed px-2 py-2 opacity-90"
                >
                  <div className="pointer-events-none">
                    <SafeHtml html={signature.data.html} allowImages title="Signature" />
                  </div>
                </div>
              )}
            </div>
          )}
          {kind === 'reply' && (
            <p
              className={cn(
                'text-xs',
                willEmail === false
                  ? 'text-amber-700 dark:text-amber-400'
                  : 'text-muted-foreground',
              )}
              role={willEmail === false ? 'status' : undefined}
            >
              {emailNotice}
            </p>
          )}
          <TimeStrip
            log={{
              ...time,
              setLogging: (on) => {
                setAskSkip(false);
                time.setLogging(on);
              },
            }}
            error={timeError}
          />
          {askCc && (
            <div
              role="alert"
              className="grid gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm dark:border-amber-800 dark:bg-amber-950/40"
            >
              <span>
                Update the Cc list on this ticket?
                {ccAdded.length > 0 && <> Added: {ccAdded.join(', ')}.</>}
                {ccRemoved.length > 0 && <> Removed: {ccRemoved.join(', ')}.</>} Later replies go to
                the new list.
              </span>
              <span className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={send.isPending || checking}
                  onClick={(e) => void submit(e, true, true)}
                >
                  Yes, update and send
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setAskCc(false)}>
                  No, go back
                </Button>
              </span>
            </div>
          )}
          {askSkip && !time.logging && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm dark:border-amber-800 dark:bg-amber-950/40"
            >
              <span>{kind === 'note' ? 'Add note' : 'Send'} without logging time?</span>
              <span className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    time.setLogging(true);
                    setAskSkip(false);
                  }}
                >
                  Log time
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={send.isPending}
                  onClick={(e) => submit(e, true)}
                >
                  {kind === 'note' ? 'Add note anyway' : 'Send anyway'}
                </Button>
              </span>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground">
                <Paperclip className="size-4" />
                {files.length
                  ? `${files.length} file${files.length === 1 ? '' : 's'}`
                  : 'Attach files'}
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  className="sr-only"
                  aria-label="Attach files"
                  onChange={(e) => setFiles([...(e.target.files ?? [])])}
                />
              </label>
              {kind === 'reply' && (
                <label className="inline-flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={resolution}
                    onChange={(e) => {
                      setResolution(e.target.checked);
                      // An empty box is filled with the admin's closing note (they can edit it).
                      if (e.target.checked && !body.trim()) void fillClosingNote();
                    }}
                  />
                  This reply resolves the ticket
                </label>
              )}
            </div>
            <Button
              type="submit"
              disabled={send.isPending || checking || (!body.trim() && !files.length)}
            >
              {send.isPending || checking ? (
                'Sending…'
              ) : kind === 'reply' ? (
                'Send reply'
              ) : (
                <PlusLabel>{project ? 'project note' : 'note'}</PlusLabel>
              )}
            </Button>
          </div>
          <FormError error={send.error} />
        </form>
      )}

      <div className="grid content-start gap-2">
        {messages.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (messages.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No messages yet.</p>
        ) : (
          <ol className="grid gap-2">
            {[...messages.data!].reverse().map((m) => (
              <Message key={m.id} ticket={ticket} message={m} />
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
