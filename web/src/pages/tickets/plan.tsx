import { useUnsavedGuard } from '@/lib/unsaved';
import type {
  AgentOption,
  BookSubtaskRequest,
  CompleteSubtaskRequest,
  ProjectPhaseView,
  ProjectPlan,
  ProjectSubtaskView,
  ReopenSubtaskRequest,
  TicketView,
  UpdateSubtaskRequest,
  UserSettings,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlarmClock,
  ArrowDown,
  ArrowUp,
  Building2,
  CalendarClock,
  CalendarPlus,
  Check,
  Circle,
  CircleCheck,
  Download,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { PlanBoard } from './plan-board';
import { TemplateButtons } from './plan-templates';
import { FormError } from '@/components/auth-layout';
import { PersonPicker } from '@/components/person-picker';
import { PlusLabel } from '@/components/plus-label';
import { ProgressBar } from '@/components/progress-bar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { todayIso } from '@/lib/reminders';
import { USER_SETTINGS_KEY, useUserSettings } from '@/lib/user-settings';
import { cn } from '@/lib/utils';

const dayFormat = new Intl.DateTimeFormat('en-ZA', { day: 'numeric', month: 'short' });
const stampFormat = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const clockFormat = new Intl.DateTimeFormat('en-ZA', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** "24 Dec" or "24 Dec 09:30" for a subtask's due date and time. */
export function dueLabel(date: string, time: string | null): string {
  const [y, m, d] = date.split('-').map(Number);
  const text = dayFormat.format(new Date(y!, m! - 1, d!));
  return time ? `${text} ${time}` : text;
}

/** What the add and edit form sends: valid for adding and for changing a subtask. */
type SubtaskBody = Required<Pick<UpdateSubtaskRequest, 'title'>> &
  Pick<UpdateSubtaskRequest, 'ownerUserId' | 'ownerExternal' | 'dueDate' | 'dueTime' | 'phaseId'>;

/** How long before a booked start the owner can ask to be reminded. */
export const REMINDERS: { minutes: number | null; label: string }[] = [
  { minutes: null, label: 'No reminder' },
  { minutes: 0, label: 'At the start' },
  { minutes: 5, label: '5 minutes before' },
  { minutes: 15, label: '15 minutes before' },
  { minutes: 30, label: '30 minutes before' },
  { minutes: 60, label: '1 hour before' },
  { minutes: 1440, label: '1 day before' },
];
const reminderText = (minutes: number | null) =>
  REMINDERS.find((r) => r.minutes === minutes)?.label.toLowerCase() ?? `${minutes} minutes before`;

const DURATIONS = [
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 180, label: '3 hours' },
  { minutes: 240, label: 'Half a day (4 hours)' },
  { minutes: 480, label: 'A full day (8 hours)' },
];

function planKey(ticket: TicketView) {
  return ['tickets', ticket.reference, 'plan'];
}

/** Sends one change to the plan and puts the answer (the whole plan) in place. */
export function usePlanCall(ticket: TicketView) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ method, path, body }: { method: string; path: string; body?: unknown }) =>
      api<ProjectPlan>(`/tickets/${ticket.reference}/plan${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    onSuccess: (plan) => {
      queryClient.setQueryData(planKey(ticket), plan);
      // Progress on the lists, the history, the calendar and the owners' Tasks pages.
      void queryClient.invalidateQueries({ queryKey: ['tickets'] });
      void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      void queryClient.invalidateQueries({ queryKey: ['project-subtasks'] });
    },
  });
}

export type Call = ReturnType<typeof usePlanCall>;

/**
 * A project ticket's plan: ordered phases with
 * subtasks that are ticked off, a progress bar for each phase and overall, and a PDF
 * progress report. Changes save straight away. The ticket's team and project managers change
 * the plan; a subtask's own agent can tick it and book their time for it.
 */
export function PlanSection({ ticket, userId }: { ticket: TicketView; userId: string }) {
  const plan = useQuery({
    queryKey: planKey(ticket),
    queryFn: () => api<ProjectPlan>(`/tickets/${ticket.reference}/plan`),
  });
  const call = usePlanCall(ticket);
  const [phaseName, setPhaseName] = useState('');
  const queryClient = useQueryClient();
  const settings = useUserSettings();
  // The chosen view is kept on the person's profile, so it follows them to any device.
  const view = settings.data?.planView ?? 'board';
  const setView = (next: 'list' | 'board') => {
    queryClient.setQueryData<UserSettings>(USER_SETTINGS_KEY, (old) => ({
      nativeScrollbars: false,
      ...old,
      planView: next,
    }));
    api<UserSettings>('/user-settings', {
      method: 'PUT',
      body: JSON.stringify({ planView: next }),
    }).then(
      (saved) => queryClient.setQueryData(USER_SETTINGS_KEY, saved),
      () => queryClient.invalidateQueries({ queryKey: USER_SETTINGS_KEY }),
    );
  };
  const data = plan.data;
  const locked = ticket.status === 'cancelled';

  return (
    <section aria-label="Plan" className="grid gap-2 rounded-md border bg-card p-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Plan</h2>
        <div
          role="group"
          aria-label="Plan view"
          className="flex overflow-hidden rounded-md border text-sm"
        >
          {(['board', 'list'] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={cn(
                'px-2 py-1 capitalize',
                view === v ? 'bg-teal-600 text-white' : 'hover:bg-accent',
              )}
            >
              {v}
            </button>
          ))}
        </div>
        <a
          href={`/api/tickets/${ticket.reference}/plan/report`}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-sm hover:bg-accent"
        >
          <Download className="size-4" aria-hidden /> Progress report
        </a>
        {data?.canEdit && !locked && (
          <TemplateButtons
            ticket={ticket}
            hasPhases={data.phases.length > 0}
            applying={call.isPending}
            onApply={(templateId, done) =>
              call.mutate(
                { method: 'POST', path: '/apply-template', body: { templateId } },
                { onSuccess: done },
              )
            }
          />
        )}
        {plan.data?.canBill && (
          <span className="flex items-center gap-1 text-sm">
            <span className="text-muted-foreground">Billing report (internal):</span>
            <a
              href={`/api/tickets/${ticket.reference}/plan/billing.csv`}
              className="rounded-md border px-2 py-1 hover:bg-accent"
            >
              CSV
            </a>
            <a
              href={`/api/tickets/${ticket.reference}/plan/billing.pdf`}
              className="rounded-md border px-2 py-1 hover:bg-accent"
            >
              PDF
            </a>
          </span>
        )}
      </div>
      <FormError error={plan.error ?? call.error} />
      {plan.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        data && (
          <>
            <div className="grid gap-1">
              <div className="flex justify-between text-sm">
                <span>Overall progress</span>
                <span className="font-medium">
                  {data.percent}% · {data.done} of {data.total} subtasks
                </span>
              </div>
              <ProgressBar done={data.done} total={data.total} label="Overall progress" />
            </div>
            {data.canEdit && !locked && (
              <form
                className="relative"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!phaseName.trim()) return;
                  call.mutate(
                    { method: 'POST', path: '/phases', body: { name: phaseName } },
                    { onSuccess: () => setPhaseName('') },
                  );
                }}
              >
                <Input
                  aria-label="New phase name"
                  placeholder="New phase, such as Site survey"
                  maxLength={100}
                  className="pr-10"
                  value={phaseName}
                  onChange={(e) => setPhaseName(e.target.value)}
                />
                <button
                  type="submit"
                  aria-label="Add phase"
                  title="Add phase"
                  disabled={call.isPending || !phaseName.trim()}
                  className="absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  <Plus className="size-3.5" aria-hidden />
                </button>
              </form>
            )}
            {data.phases.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No phases yet.{data.canEdit && ' Add the first phase above.'}
              </p>
            )}
            {view === 'board' ? (
              <PlanBoard ticket={ticket} plan={data} call={call} userId={userId} />
            ) : (
              <ol className="grid gap-2">
                {data.phases.map((phase, i) => (
                  <PhaseBlock
                    key={phase.id}
                    phase={phase}
                    index={i}
                    last={i === data.phases.length - 1}
                    plan={data}
                    call={call}
                    userId={userId}
                    editable={data.canEdit && !locked}
                    locked={locked}
                  />
                ))}
              </ol>
            )}
          </>
        )
      )}
    </section>
  );
}

function PhaseBlock({
  phase,
  index,
  last,
  plan,
  call,
  userId,
  editable,
  locked,
}: {
  phase: ProjectPhaseView;
  index: number;
  last: boolean;
  plan: ProjectPlan;
  call: Call;
  userId: string;
  editable: boolean;
  locked: boolean;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(phase.name);
  const [adding, setAdding] = useState(false);
  const order = plan.phases.map((p) => p.id);
  const move = (by: -1 | 1) => {
    const next = [...order];
    next.splice(index + by, 0, next.splice(index, 1)[0]!);
    call.mutate({ method: 'PUT', path: '/phases/order', body: { order: next } });
  };
  const subtaskOrder = phase.subtasks.map((t) => t.id);
  const moveSubtask = (i: number, by: -1 | 1) => {
    const next = [...subtaskOrder];
    next.splice(i + by, 0, next.splice(i, 1)[0]!);
    call.mutate({
      method: 'PUT',
      path: `/phases/${phase.id}/subtasks/order`,
      body: { order: next },
    });
  };
  useUnsavedGuard(renaming && name.trim() !== phase.name);
  const percent = phase.total === 0 ? 0 : Math.round((phase.done / phase.total) * 100);

  return (
    <li className="grid gap-2 rounded-md border p-2" aria-label={`Phase ${phase.name}`}>
      <div className="flex flex-wrap items-center gap-2">
        {renaming ? (
          <form
            className="flex flex-1 gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim()) return;
              call.mutate(
                { method: 'PATCH', path: `/phases/${phase.id}`, body: { name } },
                { onSuccess: () => setRenaming(false) },
              );
            }}
          >
            <Input
              aria-label="Phase name"
              value={name}
              maxLength={100}
              autoFocus
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" size="icon" variant="save" aria-label="Save name">
              <Check />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Cancel"
              onClick={() => {
                setName(phase.name);
                setRenaming(false);
              }}
            >
              <X />
            </Button>
          </form>
        ) : (
          <h3 className="flex-1 font-medium break-words">
            {index + 1}. {phase.name}
            {phase.complete && (
              <span className="ml-2 rounded-full bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
                Done
              </span>
            )}
          </h3>
        )}
        {editable && !renaming && (
          <span className="flex items-center">
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Move ${phase.name} up`}
              disabled={index === 0 || call.isPending}
              onClick={() => move(-1)}
            >
              <ArrowUp />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Move ${phase.name} down`}
              disabled={last || call.isPending}
              onClick={() => move(1)}
            >
              <ArrowDown />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Rename ${phase.name}`}
              onClick={() => setRenaming(true)}
            >
              <Pencil />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Remove ${phase.name}`}
              disabled={phase.done > 0}
              title={phase.done > 0 ? 'Reopen its completed subtasks first' : undefined}
              onClick={() => {
                if (
                  phase.total === 0 ||
                  window.confirm(`Remove “${phase.name}” and its ${phase.total} subtasks?`)
                ) {
                  call.mutate({ method: 'DELETE', path: `/phases/${phase.id}` });
                }
              }}
            >
              <Trash2 />
            </Button>
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <ProgressBar done={phase.done} total={phase.total} label={`Progress of ${phase.name}`} />
        <span className="whitespace-nowrap">
          {percent}% ({phase.done}/{phase.total})
        </span>
      </div>
      <ul className="grid gap-1">
        {phase.subtasks.map((t, i) => (
          <SubtaskRow
            key={t.id}
            subtask={t}
            phases={plan.phases}
            phaseId={phase.id}
            call={call}
            userId={userId}
            editable={editable}
            locked={locked}
            first={i === 0}
            last={i === phase.subtasks.length - 1}
            onMove={(by) => moveSubtask(i, by)}
            canReopen={plan.canReopen}
            timeRequired={plan.timeRequired}
            lastOpen={!t.done && phase.total - phase.done === 1}
          />
        ))}
      </ul>
      {editable &&
        (adding ? (
          <SubtaskForm
            call={call}
            submitLabel="Add subtask"
            onSubmit={(body, done) =>
              call.mutate(
                {
                  method: 'POST',
                  path: `/phases/${phase.id}/subtasks`,
                  body,
                },
                { onSuccess: done },
              )
            }
            onCancel={() => setAdding(false)}
          />
        ) : (
          <button
            type="button"
            className="flex w-fit items-center gap-1 rounded-md px-2 py-1 text-sm font-medium text-primary hover:bg-accent"
            onClick={() => setAdding(true)}
          >
            <PlusLabel>Subtask</PlusLabel>
          </button>
        ))}
    </li>
  );
}

function SubtaskRow({
  subtask: t,
  phases,
  phaseId,
  call,
  userId,
  editable,
  locked,
  first,
  last,
  onMove,
  canReopen,
  timeRequired,
  lastOpen,
}: {
  subtask: ProjectSubtaskView;
  phases: ProjectPhaseView[];
  phaseId: string;
  call: Call;
  userId: string;
  editable: boolean;
  locked: boolean;
  first: boolean;
  last: boolean;
  onMove: (by: -1 | 1) => void;
  canReopen: boolean;
  timeRequired: boolean;
  /** This is the only subtask of its phase that isn't complete yet. */
  lastOpen: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [booking, setBooking] = useState(false);
  const mine = t.owner?.id === userId;
  const canComplete = (editable || mine) && !locked && !t.done;
  const [completing, setCompleting] = useState(false);
  const [reopening, setReopening] = useState(false);
  const update = (body: UpdateSubtaskRequest, done?: () => void) =>
    call.mutate(
      { method: 'PATCH', path: `/subtasks/${t.id}`, body },
      done ? { onSuccess: done } : undefined,
    );

  if (editing) {
    return (
      <li>
        <SubtaskForm
          call={call}
          initial={t}
          submitLabel="Save"
          phases={phases}
          phaseId={phaseId}
          onSubmit={(body, done) => update(body, done)}
          onCancel={() => setEditing(false)}
          onDone={() => setEditing(false)}
        />
      </li>
    );
  }
  return (
    <li className="grid gap-1 rounded px-1 py-1 hover:bg-accent/40">
      <div className="flex items-start gap-2">
        {t.done ? (
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-label="Complete" />
        ) : (
          <Circle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-label="Not done" />
        )}
        <div className="min-w-0 flex-1">
          <span
            className={cn(
              'block break-words text-sm',
              t.done && 'text-muted-foreground line-through',
            )}
          >
            {t.title}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            {t.owner && (
              <span className="flex items-center gap-1">
                <User className="size-3" aria-hidden /> {t.owner.displayName}
              </span>
            )}
            {t.ownerExternal && (
              <span className="flex items-center gap-1 italic">
                <Building2 className="size-3" aria-hidden /> {t.ownerExternal}
              </span>
            )}
            {t.dueDate && (
              <span className="flex items-center gap-1">
                <CalendarClock className="size-3" aria-hidden /> Due{' '}
                {dueLabel(t.dueDate, t.dueTime)}
              </span>
            )}
            {t.scheduledStart && t.scheduledEnd && (
              <span className="flex items-center gap-1 text-teal-700 dark:text-teal-300">
                <AlarmClock className="size-3" aria-hidden /> Booked{' '}
                {stampFormat.format(new Date(t.scheduledStart))}–
                {clockFormat.format(new Date(t.scheduledEnd))}
                {t.remindMinutes !== null && `, reminder ${reminderText(t.remindMinutes)}`}
              </span>
            )}
          </span>
        </div>
        <span className="flex items-center">
          {canComplete && (
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Mark ${t.title} complete`}
              title="Mark complete"
              onClick={() => setCompleting((c) => !c)}
            >
              <Check />
            </Button>
          )}
          {t.done && canReopen && !locked && (
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Reopen ${t.title}`}
              title="Reopen"
              onClick={() => setReopening((c) => !c)}
            >
              <RotateCcw />
            </Button>
          )}
          {mine && !t.done && !locked && (
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Book time for ${t.title}`}
              title="Book time on my calendar"
              onClick={() => setBooking((b) => !b)}
            >
              <CalendarPlus />
            </Button>
          )}
          {editable && !t.done && (
            <>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Move ${t.title} up`}
                disabled={first || call.isPending}
                onClick={() => onMove(-1)}
              >
                <ArrowUp />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Move ${t.title} down`}
                disabled={last || call.isPending}
                onClick={() => onMove(1)}
              >
                <ArrowDown />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Edit ${t.title}`}
                onClick={() => setEditing(true)}
              >
                <Pencil />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Remove ${t.title}`}
                onClick={() => call.mutate({ method: 'DELETE', path: `/subtasks/${t.id}` })}
              >
                <Trash2 />
              </Button>
            </>
          )}
        </span>
      </div>
      {booking && <BookForm subtask={t} call={call} onDone={() => setBooking(false)} />}
      {completing && (
        <CompleteForm
          subtask={t}
          call={call}
          finishesPhase={lastOpen}
          timeRequired={timeRequired}
          onDone={() => setCompleting(false)}
        />
      )}
      {reopening && <ReopenForm subtask={t} call={call} onDone={() => setReopening(false)} />}
    </li>
  );
}

/** Adds or edits a subtask: title, owner (an agent or an outside name), due date and time. */
export function SubtaskForm({
  call,
  initial,
  submitLabel,
  phases,
  phaseId,
  onSubmit,
  onCancel,
  onDone,
}: {
  call: Call;
  initial?: ProjectSubtaskView;
  submitLabel: string;
  phases?: ProjectPhaseView[];
  phaseId?: string;
  onSubmit: (body: SubtaskBody, done: () => void) => void;
  onCancel: () => void;
  onDone?: () => void;
}) {
  const colleagues = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<AgentOption[]>('/colleagues'),
    retry: false,
  });
  const [title, setTitle] = useState(initial?.title ?? '');
  const [ownerKind, setOwnerKind] = useState<'none' | 'agent' | 'outside'>(
    initial?.owner ? 'agent' : initial?.ownerExternal ? 'outside' : 'none',
  );
  const [agent, setAgent] = useState<AgentOption | null>(
    initial?.owner ? { id: initial.owner.id, displayName: initial.owner.displayName } : null,
  );
  const [outside, setOutside] = useState(initial?.ownerExternal ?? '');
  const [date, setDate] = useState(initial?.dueDate ?? '');
  const [time, setTime] = useState(initial?.dueTime ?? '');
  const [phase, setPhase] = useState(phaseId ?? '');
  const [problem, setProblem] = useState('');

  const submit = () => {
    if (!title.trim()) return setProblem('Give the subtask a title.');
    if (ownerKind === 'agent' && !agent) return setProblem('Pick the agent, or choose No owner.');
    if (ownerKind === 'outside' && !outside.trim()) return setProblem('Type the name or company.');
    setProblem('');
    const body: SubtaskBody = {
      title,
      ownerUserId: ownerKind === 'agent' ? agent!.id : null,
      ownerExternal: ownerKind === 'outside' ? outside.trim() : null,
      dueDate: date || null,
      dueTime: date && time ? time : null,
    };
    if (initial && phase && phase !== phaseId) body.phaseId = phase;
    onSubmit(body, () => {
      setTitle('');
      setOutside('');
      setDate('');
      setTime('');
      setAgent(null);
      setOwnerKind('none');
      onDone?.();
    });
  };

  return (
    <form
      className="grid gap-2 rounded-md border bg-background p-2"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Input
        aria-label="Subtask title"
        placeholder="What needs doing?"
        maxLength={300}
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Owner"
          className="w-40"
          value={ownerKind}
          onChange={(e) => setOwnerKind(e.target.value as typeof ownerKind)}
        >
          <option value="none">No owner</option>
          <option value="agent">An agent</option>
          <option value="outside">Outside person or company</option>
        </Select>
        {ownerKind === 'agent' && (
          <PersonPicker
            label="Agent"
            people={colleagues.data ?? []}
            value={agent}
            onPick={setAgent}
            placeholder="Type a name…"
          />
        )}
        {ownerKind === 'outside' && (
          <Input
            aria-label="Outside name"
            className="w-64"
            placeholder="Name or company, such as ACME"
            maxLength={100}
            value={outside}
            onChange={(e) => setOutside(e.target.value)}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="date"
          aria-label="Due date"
          className="w-40"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <Input
          type="time"
          aria-label="Due time"
          className="w-32"
          value={time}
          disabled={!date}
          onChange={(e) => setTime(e.target.value)}
        />
        {phases && phases.length > 1 && (
          <Select
            aria-label="Phase"
            className="w-48"
            value={phase}
            onChange={(e) => setPhase(e.target.value)}
          >
            {phases.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
      </div>
      {(problem || call.error) && (
        <p role="alert" className="text-sm text-destructive">
          {problem || (call.error as Error).message}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          variant={submitLabel === 'Save' ? 'save' : 'default'}
          disabled={call.isPending}
        >
          {submitLabel}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/**
 * The owner books their own time for a subtask: a day, a start, how long, and when to be
 * reminded (15 minutes before by default). It shows on their calendar at once.
 */
function BookForm({
  subtask,
  call,
  onDone,
}: {
  subtask: ProjectSubtaskView;
  call: Call;
  onDone: () => void;
}) {
  const start = subtask.scheduledStart ? new Date(subtask.scheduledStart) : null;
  const end = subtask.scheduledEnd ? new Date(subtask.scheduledEnd) : null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const [date, setDate] = useState(
    start
      ? `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`
      : (subtask.dueDate ?? todayIso()),
  );
  const [time, setTime] = useState(
    start ? `${pad(start.getHours())}:${pad(start.getMinutes())}` : '09:00',
  );
  const [minutes, setMinutes] = useState(
    start && end ? Math.round((end.getTime() - start.getTime()) / 60_000) : 60,
  );
  const [remind, setRemind] = useState<number | null>(start ? subtask.remindMinutes : 15);

  const save = () => {
    const from = new Date(`${date}T${time}`);
    const to = new Date(from.getTime() + minutes * 60_000);
    const body: BookSubtaskRequest = {
      booking: { start: from.toISOString(), end: to.toISOString(), remindMinutes: remind },
    };
    call.mutate(
      { method: 'PUT', path: `/subtasks/${subtask.id}/booking`, body },
      { onSuccess: onDone },
    );
  };

  return (
    <form
      className="ml-6 grid gap-2 rounded-md border bg-background p-2"
      aria-label={`Book time for ${subtask.title}`}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="date"
          aria-label="Day"
          className="w-40"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          required
        />
        <Input
          type="time"
          aria-label="Start time"
          className="w-32"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          required
        />
        <Select
          aria-label="How long"
          className="w-52"
          value={String(minutes)}
          onChange={(e) => setMinutes(Number(e.target.value))}
        >
          {DURATIONS.map((d) => (
            <option key={d.minutes} value={d.minutes}>
              {d.label}
            </option>
          ))}
          {!DURATIONS.some((d) => d.minutes === minutes) && (
            <option value={minutes}>{minutes} minutes</option>
          )}
        </Select>
        <Select
          aria-label="Reminder"
          className="w-48"
          value={remind === null ? '' : String(remind)}
          onChange={(e) => setRemind(e.target.value === '' ? null : Number(e.target.value))}
        >
          {REMINDERS.map((r) => (
            <option key={r.label} value={r.minutes === null ? '' : String(r.minutes)}>
              {r.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={call.isPending}>
          Book it
        </Button>
        {subtask.scheduledStart && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={call.isPending}
            onClick={() =>
              call.mutate(
                {
                  method: 'PUT',
                  path: `/subtasks/${subtask.id}/booking`,
                  body: { booking: null } satisfies BookSubtaskRequest,
                },
                { onSuccess: onDone },
              )
            }
          >
            Remove booking
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const TEXTAREA =
  'w-full rounded-md border bg-background p-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

/**
 * Marks a subtask complete: a note on how it went is
 * required and is saved as an internal note on the ticket; time spent is optional unless
 * Admin, Time makes it compulsory (more than 0 minutes). Completion is final.
 */
export function CompleteForm({
  subtask,
  call,
  finishesPhase,
  timeRequired = false,
  onDone,
}: {
  subtask: ProjectSubtaskView;
  call: Call;
  finishesPhase: boolean;
  /** Admin, Time: time above 0 minutes is compulsory. */
  timeRequired?: boolean;
  onDone: () => void;
}) {
  const [note, setNote] = useState('');
  const [phaseNote, setPhaseNote] = useState('');
  const [hours, setHours] = useState('');
  const [mins, setMins] = useState('');
  const [billable, setBillable] = useState(true);
  const [problem, setProblem] = useState('');
  useEffect(() => call.reset(), []); // eslint-disable-line react-hooks/exhaustive-deps
  const minutes = Math.max(0, Math.round((Number(hours) || 0) * 60 + (Number(mins) || 0)));

  return (
    <form
      className="ml-6 grid gap-2 rounded-md border bg-background p-2"
      aria-label={`Complete ${subtask.title}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (!note.trim()) return setProblem('Say how it went, in a note.');
        if (minutes > 1440) return setProblem('Time spent can be at most 24 hours.');
        if (timeRequired && minutes <= 0) {
          return setProblem('Time spent is compulsory. Enter more than 0 minutes.');
        }
        setProblem('');
        const body: CompleteSubtaskRequest = {
          note,
          time: minutes > 0 ? { minutes, billable } : null,
          phaseNote: finishesPhase && phaseNote.trim() ? phaseNote : null,
        };
        call.mutate(
          { method: 'POST', path: `/subtasks/${subtask.id}/complete`, body },
          { onSuccess: onDone },
        );
      }}
    >
      <p className="text-xs text-muted-foreground">
        Completing is final. Your note is added to the ticket as an internal note.
      </p>
      <textarea
        aria-label="Completion note"
        className={TEXTAREA}
        rows={3}
        placeholder="How did it go? Note any issues."
        maxLength={5000}
        autoFocus
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>Time spent{timeRequired && ' (compulsory)'}</span>
        <Input
          type="number"
          min={0}
          max={24}
          aria-label="Hours spent"
          className="w-20"
          placeholder="0"
          value={hours}
          onChange={(e) => setHours(e.target.value)}
        />
        <span>h</span>
        <Input
          type="number"
          min={0}
          max={59}
          aria-label="Minutes spent"
          className="w-20"
          placeholder="0"
          value={mins}
          onChange={(e) => setMins(e.target.value)}
        />
        <span>min</span>
        {minutes > 0 && (
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={billable}
              onChange={(e) => setBillable(e.target.checked)}
            />{' '}
            Billable
          </label>
        )}
      </div>
      {finishesPhase && (
        <textarea
          aria-label="Phase note"
          className={TEXTAREA}
          rows={2}
          placeholder="This finishes the phase. How did the phase go? (optional)"
          maxLength={5000}
          value={phaseNote}
          onChange={(e) => setPhaseNote(e.target.value)}
        />
      )}
      {(problem || call.error) && (
        <p role="alert" className="text-sm text-destructive">
          {problem || (call.error as Error).message}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={call.isPending}>
          Mark complete
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** Reopens a completed subtask, with a reason that is saved as an internal note. */
export function ReopenForm({
  subtask,
  call,
  onDone,
}: {
  subtask: ProjectSubtaskView;
  call: Call;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  useEffect(() => call.reset(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <form
      className="ml-6 grid gap-2 rounded-md border bg-background p-2"
      aria-label={`Reopen ${subtask.title}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (!reason.trim()) return;
        call.mutate(
          {
            method: 'POST',
            path: `/subtasks/${subtask.id}/reopen`,
            body: { reason } satisfies ReopenSubtaskRequest,
          },
          { onSuccess: onDone },
        );
      }}
    >
      <textarea
        aria-label="Reason for reopening"
        className={TEXTAREA}
        rows={2}
        placeholder="Why is it being reopened? This is added to the ticket as an internal note."
        maxLength={2000}
        autoFocus
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      {call.error && (
        <p role="alert" className="text-sm text-destructive">
          {(call.error as Error).message}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={call.isPending || !reason.trim()}>
          Reopen
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
