import type {
  AgentOption,
  AuthUser,
  MyProjectSubtask,
  PersonalTaskView,
  TicketPage,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CirclePlus,
  AlarmClock,
} from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { KindBadge } from '@/components/kind-badge';
import { PersonPicker } from '@/components/person-picker';
import { api } from '@/lib/api';
import { reminderLabel } from '@/lib/reminders';
import { navigate } from '@/lib/navigation';
import { referenceLabel } from '@/lib/reference';
import { OPEN_STATUSES } from '@/lib/tickets';
import { TaskEditor } from './editor';
import { dueLabel } from '@/pages/tickets/plan';
import { groupTasks } from './groups';
import { cn } from '@/lib/utils';
import { TASKS_KEY, TaskDialog } from '@/pages/tickets/tasks';

/**
 * The Tasks page: a simple to-do list like Google Tasks. Overdue tasks come first, then a Today
 * group and an Upcoming group (tomorrow onward), then tasks with no date; done tasks move into the Completed section at the end of the day. A colleague's list can be
 * viewed (read-only) by typing their name in the picker.
 */
export function TasksPage({ user }: { user: AuthUser }) {
  const queryClient = useQueryClient();
  const me: AgentOption = { id: user.id, displayName: user.displayName };
  const [viewing, setViewing] = useState<AgentOption>(me);
  const mine = viewing.id === user.id;
  const people = useQuery({
    queryKey: ['colleagues'],
    queryFn: () => api<AgentOption[]>('/colleagues'),
    // People who don't work tickets can't list colleagues; they just see their own tasks.
    retry: false,
  });
  const tasks = useQuery({
    queryKey: mine ? TASKS_KEY : ['colleague-tasks', viewing.id],
    queryFn: () => api<PersonalTaskView[]>(mine ? '/my-tasks' : `/colleagues/${viewing.id}/tasks`),
  });
  // Open project tickets given to this person, soonest due first.
  const projects = useQuery({
    queryKey: ['tickets', 'projects', viewing.id],
    queryFn: () =>
      api<TicketPage>(
        `/tickets?kind=project&assignee=${viewing.id}&status=${OPEN_STATUSES.join(',')}&sort=due`,
      ),
  });
  const projectTickets = projects.data?.tickets ?? [];
  // Subtasks of project plans that are this person's to do.
  const subtasks = useQuery({
    queryKey: ['project-subtasks', viewing.id],
    queryFn: () =>
      api<MyProjectSubtask[]>(
        mine ? '/project-subtasks' : `/project-subtasks?userId=${viewing.id}`,
      ),
  });
  const projectSubtasks = subtasks.data ?? [];
  const [editing, setEditing] = useState<PersonalTaskView | 'new' | null>(null);
  const [showCompleted, setShowCompleted] = useState(false);
  const [adding, setAdding] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['calendar'] });
    return queryClient.invalidateQueries({ queryKey: TASKS_KEY });
  };
  const toggle = useMutation({
    mutationFn: (task: PersonalTaskView) =>
      api<PersonalTaskView>(`/my-tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ done: task.doneAt === null }),
      }),
    onSettled: refresh,
  });
  const list = tasks.data ?? [];
  const open = list.filter((t) => !t.doneAt);
  const doneToday = list.filter((t) => t.doneAt && !t.archived);
  const completed = list.filter((t) => t.archived);
  const now = new Date();
  const groups = groupTasks(open, now);

  const row = (task: PersonalTaskView) => {
    const done = task.doneAt !== null;
    const when = task.remindAt && !done ? new Date(task.remindAt) : null;
    return (
      <li
        key={task.id}
        className={cn('flex items-start gap-2 rounded-md px-2 py-2', mine && 'hover:bg-accent/50')}
      >
        <button
          type="button"
          disabled={!mine}
          aria-label={done ? `Mark “${task.title}” as not done` : `Mark “${task.title}” as done`}
          className={cn(
            'shrink-0 text-muted-foreground disabled:cursor-default',
            mine && 'hover:text-foreground',
          )}
          onClick={() => toggle.mutate(task)}
        >
          {done ? <CircleCheck className="size-5 text-primary" /> : <Circle className="size-5" />}
        </button>
        <button
          type="button"
          disabled={!mine}
          className="grid min-w-0 flex-1 gap-1 text-left text-sm disabled:cursor-default"
          onClick={() => setEditing(task)}
        >
          <span className={cn('break-words', done && 'text-muted-foreground line-through')}>
            {task.title}
          </span>
          {task.dueDate && !done && (
            <span className="flex w-fit items-center gap-1 rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
              <CalendarClock className="size-3" /> Due {task.dueDate}
              {task.dueTime ? `, ${task.dueTime}` : ''}
            </span>
          )}
          {when && (
            <span
              className={cn(
                'flex w-fit items-center gap-1 rounded-full border px-2 py-0.5 text-xs',
                when < now ? 'border-destructive/40 text-destructive' : 'text-muted-foreground',
              )}
            >
              <AlarmClock className="size-3" /> {reminderLabel(task.remindAt!)}
            </span>
          )}
        </button>
      </li>
    );
  };

  return (
    <div className="mx-auto grid w-full max-w-2xl gap-2.5 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">
          {mine ? 'Tasks' : `${viewing.displayName}’s tasks`}
        </h1>
        {people.isSuccess && (
          <PersonPicker
            label="Show tasks for"
            people={[me, ...people.data.filter((p) => p.id !== user.id)]}
            value={viewing}
            onPick={setViewing}
            placeholder="Show tasks for…"
          />
        )}
      </div>
      {!mine && (
        <p className="text-sm text-muted-foreground">
          You are viewing a colleague’s list. Only they can change it.{' '}
          <button type="button" className="underline" onClick={() => setViewing(me)}>
            Back to my tasks
          </button>
        </p>
      )}
      {mine &&
        (adding ? (
          <div className="rounded-md border bg-card p-2">
            <TaskEditor onSaved={() => setAdding(false)} onCancel={() => setAdding(false)} />
          </div>
        ) : (
          <button
            type="button"
            className="flex w-fit items-center gap-2 rounded-md px-2 py-1 text-sm font-medium text-primary hover:bg-accent"
            onClick={() => setAdding(true)}
          >
            <CirclePlus className="size-5" /> Add a task
          </button>
        ))}
      <FormError error={toggle.error ?? tasks.error} />
      {tasks.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          {open.length + doneToday.length + projectTickets.length + projectSubtasks.length === 0 ? (
            <p className="text-sm text-muted-foreground">No tasks.</p>
          ) : (
            <div className="grid gap-2.5">
              {projectTickets.length + projectSubtasks.length > 0 && (
                <section aria-label="Projects" className="grid gap-1">
                  <h2 className="px-2 text-sm font-semibold">Projects</h2>
                  <ul className="grid gap-1">
                    {projectTickets.map((t) => (
                      <li key={t.id}>
                        <a
                          href={`/tickets/${t.reference}`}
                          onClick={(e) => {
                            e.preventDefault();
                            navigate(`/tickets/${t.reference}`);
                          }}
                          className="grid gap-1 rounded-md px-2 py-2 text-sm hover:bg-accent/50"
                        >
                          <span className="break-words">
                            <KindBadge kind={t.kind} className="mr-2" />
                            {t.subject}
                          </span>
                          <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span className="font-mono">{referenceLabel(t.reference)}</span>
                            {t.dueAt ? (
                              <span
                                className={cn(
                                  'flex w-fit items-center gap-1 rounded-full border px-2 py-0.5',
                                  new Date(t.dueAt) < now &&
                                    'border-destructive/40 text-destructive',
                                )}
                              >
                                <CalendarClock className="size-3" /> Due{' '}
                                {new Date(t.dueAt).toLocaleString([], {
                                  dateStyle: 'medium',
                                  timeStyle: 'short',
                                })}
                              </span>
                            ) : (
                              <span>No due date</span>
                            )}
                          </span>
                        </a>
                      </li>
                    ))}
                    {projectSubtasks.map((t) => (
                      <li
                        key={t.id}
                        className="flex items-start gap-2 rounded-md px-2 py-2 text-sm"
                      >
                        {t.done ? (
                          <CircleCheck
                            className="mt-0.5 size-4 shrink-0 text-emerald-600"
                            aria-label="Complete"
                          />
                        ) : (
                          <Circle
                            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                            aria-label="Not done"
                          />
                        )}
                        <div className="grid min-w-0 gap-0.5">
                          <span
                            className={cn(
                              'break-words',
                              t.done && 'text-muted-foreground line-through',
                            )}
                          >
                            {t.title}
                          </span>
                          <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <a
                              href={`/tickets/${t.ticket.reference}`}
                              onClick={(e) => {
                                e.preventDefault();
                                navigate(`/tickets/${t.ticket.reference}`);
                              }}
                              className="hover:underline"
                            >
                              <span className="font-mono">
                                {referenceLabel(t.ticket.reference)}
                              </span>{' '}
                              {t.ticket.subject} · {t.phase}
                            </a>
                            {t.dueDate && (
                              <span className="flex items-center gap-1">
                                <CalendarClock className="size-3" /> Due{' '}
                                {dueLabel(t.dueDate, t.dueTime)}
                              </span>
                            )}
                            {t.scheduledStart && (
                              <span className="flex items-center gap-1">
                                <AlarmClock className="size-3" /> Booked{' '}
                                {new Date(t.scheduledStart).toLocaleString([], {
                                  dateStyle: 'medium',
                                  timeStyle: 'short',
                                })}
                              </span>
                            )}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {groups.overdue.length > 0 && (
                <section aria-label="Overdue" className="grid gap-1">
                  <h2 className="px-2 text-sm font-semibold text-destructive">Overdue</h2>
                  <ul className="grid gap-1">{groups.overdue.map(row)}</ul>
                </section>
              )}
              {(groups.today.length > 0 || doneToday.length > 0) && (
                <section aria-label="Today" className="grid gap-1">
                  <h2 className="px-2 text-sm font-semibold">Today</h2>
                  <ul className="grid gap-1">{[...groups.today, ...doneToday].map(row)}</ul>
                </section>
              )}
              {groups.upcoming.length > 0 && (
                <section aria-label="Upcoming" className="grid gap-1">
                  <h2 className="px-2 text-sm font-semibold">Upcoming</h2>
                  <ul className="grid gap-1">{groups.upcoming.map(row)}</ul>
                </section>
              )}
              {groups.undated.length > 0 && (
                <section aria-label="No date" className="grid gap-1">
                  <h2 className="px-2 text-sm font-semibold text-muted-foreground">No date</h2>
                  <ul className="grid gap-1">{groups.undated.map(row)}</ul>
                </section>
              )}
            </div>
          )}
          <div className="border-t pt-2">
            <button
              type="button"
              className="flex items-center gap-1 text-sm font-medium"
              aria-expanded={showCompleted}
              onClick={() => setShowCompleted((v) => !v)}
            >
              {showCompleted ? (
                <ChevronDown className="size-4" />
              ) : (
                <ChevronRight className="size-4" />
              )}
              Completed ({completed.length})
            </button>
            {showCompleted && (
              <ul className="mt-1 grid gap-1" aria-label="Completed tasks">
                {completed.length === 0 ? (
                  <li className="px-2 py-1 text-sm text-muted-foreground">
                    Nothing completed yet.
                  </li>
                ) : (
                  completed.map(row)
                )}
              </ul>
            )}
          </div>
        </>
      )}
      {editing && (
        <TaskDialog
          task={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
