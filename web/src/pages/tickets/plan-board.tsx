import type { AgentOption, ProjectPlan, ProjectSubtaskView, TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { Building2, CircleCheck, GripVertical, User } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PersonPicker } from '@/components/person-picker';
import { initials } from '@/pages/calendar/shared';
import { PlusLabel } from '@/components/plus-label';
import { StatusDot } from '@/components/status-dot';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { usePresence } from '@/lib/presence';
import { cn } from '@/lib/utils';
import { CompleteForm, ReopenForm, SubtaskForm, type Call } from './plan';

/** A subtask with the phase it belongs to, for the board. */
interface Card {
  task: ProjectSubtaskView;
  phaseId: string;
  phase: string;
  /** The only subtask of its phase that isn't complete yet. */
  lastOpen: boolean;
}

type Stage = 'todo' | 'doing' | 'hold' | 'done';
const STAGES: { id: Stage; title: string }[] = [
  { id: 'todo', title: 'Not started' },
  { id: 'doing', title: 'In progress' },
  { id: 'hold', title: 'On hold' },
  { id: 'done', title: 'Complete' },
];

export const stageOf = (t: ProjectSubtaskView): Stage =>
  t.done ? 'done' : t.onHold ? 'hold' : t.started ? 'doing' : 'todo';

/** A lane's key: the agent's id, "none" for no owner, or "ext:Name" for an outside owner. */
export const laneOf = (t: ProjectSubtaskView): string =>
  t.owner ? t.owner.id : t.ownerExternal ? `ext:${t.ownerExternal}` : 'none';

/**
 * The plan as a board: subtask cards in Not started,
 * In progress and Complete columns, or in one column per person. Dragging a card (or using
 * the card's own controls, which also work from the keyboard) saves straight away, like
 * every other change to the plan. Dropping on Complete opens the usual complete form with
 * its required note; reopening a complete card asks for its reason. Whoever may change the
 * plan reassigns; a subtask's own agent may move it between Not started and In progress.
 */
export function PlanBoard({
  ticket,
  plan,
  call,
  userId,
}: {
  ticket: TicketView;
  plan: ProjectPlan;
  call: Call;
  userId: string;
}) {
  const locked = ticket.status === 'cancelled';
  const [mode, setMode] = useState<'status' | 'person'>('status');
  const [phase, setPhase] = useState('');
  const [showDone, setShowDone] = useState(false);
  const [extra, setExtra] = useState<AgentOption[]>([]);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [completing, setCompleting] = useState<Card | null>(null);
  const [reopening, setReopening] = useState<Card | null>(null);
  const [addingTo, setAddingTo] = useState<string | null>(null);
  const colleagues = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<AgentOption[]>('/colleagues'),
    retry: false,
  });

  const cards: Card[] = plan.phases
    .filter((p) => !phase || p.id === phase)
    .flatMap((p) =>
      p.subtasks.map((task) => ({
        task,
        phaseId: p.id,
        phase: p.name,
        lastOpen: !task.done && p.subtasks.filter((x) => !x.done).length === 1,
      })),
    );
  const byId = new Map(cards.map((c) => [c.task.id, c]));

  const patch = (id: string, body: object) =>
    call.mutate({ method: 'PATCH', path: `/subtasks/${id}`, body });
  const canStart = (t: ProjectSubtaskView) =>
    !locked && !t.done && (plan.canEdit || t.owner?.id === userId);
  const canComplete = canStart;
  const canAssign = (t: ProjectSubtaskView) => !locked && !t.done && plan.canEdit;

  const dropOnStage = (stage: Stage) => {
    const c = dragging ? byId.get(dragging) : undefined;
    setDragging(null);
    setOver(null);
    if (!c || stageOf(c.task) === stage) return;
    if (c.task.done) {
      if (plan.canReopen && !locked) setReopening(c);
      return;
    }
    if (stage === 'done') {
      if (canComplete(c.task)) setCompleting(c);
    } else if (canStart(c.task)) {
      patch(
        c.task.id,
        stage === 'hold' ? { onHold: true } : { started: stage === 'doing', onHold: false },
      );
    }
  };

  const dropOnLane = (lane: string) => {
    const c = dragging ? byId.get(dragging) : undefined;
    setDragging(null);
    setOver(null);
    if (!c || laneOf(c.task) === lane || !canAssign(c.task) || lane.startsWith('ext:')) return;
    patch(
      c.task.id,
      lane === 'none'
        ? { ownerUserId: null, ownerExternal: null }
        : { ownerUserId: lane, ownerExternal: null },
    );
  };

  const cardView = (c: Card) => (
    <BoardCard
      key={c.task.id}
      card={c}
      people={colleagues.data ?? []}
      draggable={
        mode === 'status'
          ? canStart(c.task) || (c.task.done && plan.canReopen && !locked)
          : canAssign(c.task)
      }
      onDragStart={() => setDragging(c.task.id)}
      onDragEnd={() => {
        setDragging(null);
        setOver(null);
      }}
      canAssign={canAssign(c.task)}
      onAssign={(p) =>
        patch(
          c.task.id,
          p
            ? { ownerUserId: p.id, ownerExternal: null }
            : { ownerUserId: null, ownerExternal: null },
        )
      }
    />
  );

  const column = (
    key: string,
    title: string,
    items: Card[],
    drop: () => void,
    droppable: boolean,
  ) => (
    <section
      key={key}
      aria-label={title}
      onDragOver={(e) => {
        if (!dragging || !droppable) return;
        e.preventDefault();
        setOver(key);
      }}
      onDragLeave={() => setOver((o) => (o === key ? null : o))}
      onDrop={(e) => {
        e.preventDefault();
        drop();
      }}
      className={cn(
        'flex min-h-24 w-64 shrink-0 flex-col gap-1.5 rounded-md border bg-muted/30 p-1.5',
        over === key && 'border-dashed border-teal-600 bg-teal-600/10',
      )}
    >
      <h3 className="flex items-center justify-between px-1 text-sm font-semibold">
        <span className="truncate">{title}</span>
        <span className="text-xs font-normal text-muted-foreground">{items.length}</span>
      </h3>
      {items.map(cardView)}
      {items.length === 0 && (
        <p className="px-1 py-2 text-xs text-muted-foreground">Nothing here.</p>
      )}
    </section>
  );

  // Person lanes: no owner, every agent who owns a card, lanes added by hand, then outside owners.
  const lanes: { key: string; title: string; droppable: boolean }[] = [
    { key: 'none', title: 'No owner', droppable: true },
  ];
  const seen = new Set<string>(['none']);
  const addLane = (key: string, title: string, droppable: boolean) => {
    if (seen.has(key)) return;
    seen.add(key);
    lanes.push({ key, title, droppable });
  };
  for (const c of cards) {
    if (c.task.owner) addLane(c.task.owner.id, c.task.owner.displayName, true);
  }
  for (const p of extra) addLane(p.id, p.displayName, true);
  for (const c of cards) {
    if (c.task.ownerExternal) addLane(`ext:${c.task.ownerExternal}`, c.task.ownerExternal, false);
  }

  return (
    <div className="grid gap-2" aria-label="Subtask board">
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Phases">
        {[{ id: '', name: 'All phases', done: 0, total: 0 }, ...plan.phases].map((p) => (
          <button
            key={p.id || 'all'}
            type="button"
            aria-pressed={phase === p.id}
            onClick={() => setPhase(p.id)}
            className={cn(
              'rounded-full border px-2.5 py-0.5 text-xs font-medium',
              phase === p.id ? 'border-teal-600 bg-teal-600 text-white' : 'hover:bg-accent',
            )}
          >
            {p.name}
            {p.id && (
              <span className={phase === p.id ? 'ml-1 opacity-80' : 'ml-1 text-muted-foreground'}>
                {p.done}/{p.total}
              </span>
            )}
          </button>
        ))}
        {plan.canEdit && !locked && plan.phases.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-xs"
            onClick={() => setAddingTo(phase || plan.phases[0]!.id)}
          >
            <PlusLabel>Subtask</PlusLabel>
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Select
          aria-label="Board columns"
          className="w-44"
          value={mode}
          onChange={(e) => setMode(e.target.value as typeof mode)}
        >
          <option value="status">Columns: status</option>
          <option value="person">Columns: person</option>
        </Select>
        {mode === 'person' && (
          <>
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={showDone}
                onChange={(e) => setShowDone(e.target.checked)}
              />
              Show complete
            </label>
            {plan.canEdit && !locked && (
              <PersonPicker
                label="Add a person's column"
                placeholder="Add a person's column…"
                people={colleagues.data ?? []}
                value={null}
                onPick={(p) => setExtra((l) => [...l, { id: p.id, displayName: p.displayName }])}
              />
            )}
          </>
        )}
        {mode === 'person' && (
          <span className="text-muted-foreground">Drag a card to a person to give it to them.</span>
        )}
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {mode === 'status'
          ? STAGES.map((s) =>
              column(
                s.id,
                s.title,
                cards.filter((c) => stageOf(c.task) === s.id),
                () => dropOnStage(s.id),
                true,
              ),
            )
          : lanes.map((l) =>
              column(
                l.key,
                l.title,
                cards.filter((c) => laneOf(c.task) === l.key && (showDone || !c.task.done)),
                () => dropOnLane(l.key),
                l.droppable,
              ),
            )}
      </div>
      {completing && (
        <Dialog title={`Complete “${completing.task.title}”`} onClose={() => setCompleting(null)}>
          <CompleteForm
            subtask={completing.task}
            call={call}
            finishesPhase={completing.lastOpen}
            timeRequired={plan.timeRequired}
            onDone={() => setCompleting(null)}
          />
        </Dialog>
      )}
      {addingTo && (
        <Dialog title="Add a subtask" onClose={() => setAddingTo(null)}>
          <div className="grid gap-2">
            <label className="grid gap-1 text-sm">
              Phase
              <Select
                aria-label="Add to phase"
                value={addingTo}
                onChange={(e) => setAddingTo(e.target.value)}
              >
                {plan.phases.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </label>
            <SubtaskForm
              call={call}
              submitLabel="Add subtask"
              onSubmit={(body, done) =>
                call.mutate(
                  { method: 'POST', path: `/phases/${addingTo}/subtasks`, body },
                  {
                    onSuccess: () => {
                      done();
                      setAddingTo(null);
                    },
                  },
                )
              }
              onCancel={() => setAddingTo(null)}
            />
          </div>
        </Dialog>
      )}
      {reopening && (
        <Dialog title={`Reopen “${reopening.task.title}”`} onClose={() => setReopening(null)}>
          <ReopenForm subtask={reopening.task} call={call} onDone={() => setReopening(null)} />
        </Dialog>
      )}
    </div>
  );
}

function BoardCard({
  card: { task: t, phase },
  people,
  draggable,
  onDragStart,
  onDragEnd,
  canAssign,
  onAssign,
}: {
  card: Card;
  people: AgentOption[];
  draggable: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  canAssign: boolean;
  onAssign: (person: AgentOption | null) => void;
}) {
  const [assigning, setAssigning] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <article
      draggable={draggable}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', t.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      className={cn(
        'grid gap-1 rounded-md border bg-card p-1.5 text-sm shadow-sm',
        draggable && 'cursor-grab active:cursor-grabbing',
        t.done && 'opacity-70',
      )}
    >
      <div className="flex items-start gap-1">
        {draggable && (
          <GripVertical className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
        {t.done && (
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-label="Complete" />
        )}
        <span className={cn('min-w-0 flex-1 break-words font-medium', t.done && 'line-through')}>
          {t.title}
        </span>
      </div>
      <span className="truncate text-xs text-muted-foreground">{phase}</span>
      {t.ownerExternal && (
        <span className="flex items-center gap-1 text-xs italic text-muted-foreground">
          <Building2 className="size-3" aria-hidden /> {t.ownerExternal}
        </span>
      )}
      {canAssign ? (
        <div className="flex items-center">
          <Button
            ref={setAnchor}
            size="icon"
            variant="outline"
            className="ml-auto size-7 shrink-0 rounded-full text-[11px] font-medium"
            aria-label={`${t.owner ? 'Reassign' : 'Assign'} ${t.title}`}
            title={t.owner ? `${t.owner.displayName} (click to change)` : 'Assign'}
            aria-haspopup="listbox"
            aria-expanded={assigning}
            onClick={() => setAssigning((v) => !v)}
          >
            {t.owner ? initials(t.owner.displayName) : <User className="size-3.5" aria-hidden />}
          </Button>
          {assigning && (
            <AssignList
              anchor={anchor}
              people={people}
              ownerId={t.owner?.id ?? null}
              onPick={(p) => {
                setAssigning(false);
                onAssign(p);
              }}
              onClose={() => setAssigning(false)}
            />
          )}
        </div>
      ) : (
        t.owner && (
          <div className="flex items-center">
            <span
              className="ml-auto inline-flex size-7 items-center justify-center rounded-full border text-[11px] font-medium"
              title={t.owner.displayName}
              aria-label={`Owner: ${t.owner.displayName}`}
            >
              {initials(t.owner.displayName)}
            </span>
          </div>
        )
      )}
    </article>
  );
}

/**
 * A small list that opens right at the Assign button: just names, sized to the longest one,
 * scrolling when there are many, with Cancel (and Remove owner) at the bottom. It is drawn
 * over the page, so the board's own scrolling can't clip it, and opens upwards near the
 * bottom of the window.
 */
function AssignList({
  anchor,
  people,
  ownerId,
  onPick,
  onClose,
}: {
  anchor: HTMLElement | null;
  people: AgentOption[];
  ownerId: string | null;
  onPick: (person: AgentOption | null) => void;
  onClose: () => void;
}) {
  const presence = usePresence();
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top?: number; bottom?: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const width = box.current?.offsetWidth ?? 200;
    const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
    const below = window.innerHeight - r.bottom;
    setPlace(
      below >= 280 || below >= r.top
        ? { left, top: r.bottom + 4 }
        : { left, bottom: window.innerHeight - r.top + 4 },
    );
  }, [anchor, people.length]);

  useEffect(() => {
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor?.contains(t)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label="Assign to"
      style={{ ...place, visibility: place ? 'visible' : 'hidden' }}
      className="field-surface fixed z-50 grid w-max min-w-40 max-w-72 gap-1 rounded-md border bg-card p-1.5 text-sm text-card-foreground shadow-md"
    >
      <p className="px-1 text-xs font-semibold text-muted-foreground">Assign to</p>
      <ul role="listbox" aria-label="People" className="max-h-56 overflow-y-auto">
        {people.map((p) => (
          <li key={p.id} role="option" aria-selected={p.id === ownerId}>
            <button
              type="button"
              className={cn(
                'w-full truncate rounded px-2 py-1 text-left hover:bg-accent',
                p.id === ownerId && 'font-medium text-teal-600',
              )}
              onClick={() => onPick({ id: p.id, displayName: p.displayName })}
            >
              <span className="flex items-center gap-1.5">
                {presence[p.id] && <StatusDot status={presence[p.id]!} />}
                <span className="truncate">{p.displayName}</span>
              </span>
            </button>
          </li>
        ))}
        {people.length === 0 && (
          <li className="px-2 py-1 text-muted-foreground">No one to pick.</li>
        )}
      </ul>
      <div className="flex items-center justify-between gap-2 border-t pt-1">
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={onClose}>
          Cancel
        </Button>
        {ownerId && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => onPick(null)}
          >
            Remove owner
          </Button>
        )}
      </div>
    </div>,
    document.body,
  );
}
