import { PlusLabel } from '@/components/plus-label';
import type { PersonalTaskView } from '@supportmain/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlarmClock, CalendarClock, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { askToNotify, reminderLabel, TASKS_KEY } from '@/lib/reminders';
import { cn } from '@/lib/utils';
import { atTime, defaultTime, SchedulePopup } from './schedule';

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const sameDay = (a: Date, b: Date) => startOfDay(a).getTime() === startOfDay(b).getTime();

const dueFormat = new Intl.DateTimeFormat('en-ZA', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});
const dueLabel = (due: { date: string; time: string | null }) =>
  `${dueFormat.format(new Date(`${due.date}T00:00`))}${due.time ? `, ${due.time}` : ''}`;

/**
 * A task's title with its reminder chips: Today, Tomorrow and a clock that opens the calendar and
 * time popup. Used for the quick-add row at the top of the Tasks page and in the edit box.
 */
export function TaskEditor({
  task,
  onSaved,
  onCancel,
  children,
  submitLabel = <PlusLabel>task</PlusLabel>,
  autoFocus = true,
  initialDue,
}: {
  task?: PersonalTaskView;
  onSaved: () => void;
  onCancel?: () => void;
  /** Extra buttons (such as Delete) shown beside the save button. */
  children?: React.ReactNode;
  submitLabel?: React.ReactNode;
  autoFocus?: boolean;
  /** For a new task: a due date (and time) to start with, such as the day clicked on the calendar. */
  initialDue?: { date: string; time: string | null };
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(task?.title ?? '');
  const [when, setWhen] = useState<Date | null>(task?.remindAt ? new Date(task.remindAt) : null);
  const [picking, setPicking] = useState(false);
  // The due date, and its time of day (HH:MM) if one was chosen.
  const [due, setDue] = useState<{ date: string; time: string | null } | null>(
    task?.dueDate ? { date: task.dueDate, time: task.dueTime } : (initialDue ?? null),
  );
  const [pickingDue, setPickingDue] = useState(false);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const save = useMutation({
    mutationFn: () =>
      api<PersonalTaskView>(task ? `/my-tasks/${task.id}` : '/my-tasks', {
        method: task ? 'PATCH' : 'POST',
        body: JSON.stringify({
          title: title.trim(),
          remindAt: when ? when.toISOString() : null,
          dueDate: due?.date ?? null,
          dueTime: due?.time ?? null,
        }),
      }),
    onSuccess: () => {
      if (when) askToNotify();
      void queryClient.invalidateQueries({ queryKey: TASKS_KEY });
      void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      setTitle('');
      setWhen(null);
      setDue(null);
      onSaved();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (title.trim()) save.mutate();
  };
  const pickDay = (offset: number) => {
    const now = new Date();
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const kept =
      when &&
      `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
    setWhen(atTime(day, kept ?? defaultTime(day, now)));
  };
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isToday = when !== null && sameDay(when, now);
  const isTomorrow = when !== null && sameDay(when, tomorrow);
  const chip = (active: boolean) =>
    cn(
      'inline-flex h-7 items-center gap-1 rounded-full border px-2 text-xs font-medium hover:bg-accent',
      active && 'border-primary bg-primary/10 text-primary',
    );

  return (
    <form onSubmit={submit} className="grid gap-2" noValidate>
      <Input
        aria-label="Task"
        placeholder="Title"
        autoFocus={autoFocus}
        maxLength={200}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <div ref={setAnchor} className="flex flex-wrap items-center gap-2">
        <button type="button" className={chip(isToday)} onClick={() => pickDay(0)}>
          Today
        </button>
        <button type="button" className={chip(isTomorrow)} onClick={() => pickDay(1)}>
          Tomorrow
        </button>
        <button
          type="button"
          aria-label={when ? `Reminder ${reminderLabel(when.toISOString())}` : 'Set a reminder'}
          className={chip(when !== null && !isToday && !isTomorrow)}
          onClick={() => {
            setPickingDue(false);
            setPicking((v) => !v);
          }}
        >
          <AlarmClock className="size-3.5" />
          {when ? reminderLabel(when.toISOString()) : null}
        </button>
        {when && (
          <button
            type="button"
            aria-label="Clear reminder"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setWhen(null)}
          >
            <X className="size-4" />
          </button>
        )}
        {picking && (
          <SchedulePopup
            anchor={anchor}
            value={when}
            onCancel={() => setPicking(false)}
            onDone={(d) => {
              setWhen(d);
              setPicking(false);
            }}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label={due ? `Due ${dueLabel(due)}` : 'Set a due date'}
          className={chip(due !== null)}
          onClick={() => {
            setPicking(false);
            setPickingDue((v) => !v);
          }}
        >
          <CalendarClock className="size-3.5" />
          {due ? `Due ${dueLabel(due)}` : 'Due date'}
        </button>
        {due && (
          <button
            type="button"
            aria-label="Clear due date"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setDue(null)}
          >
            <X className="size-4" />
          </button>
        )}
        {pickingDue && (
          <SchedulePopup
            anchor={anchor}
            optionalTime
            valueHasTime={due?.time != null}
            value={due ? atTime(new Date(`${due.date}T00:00`), due.time ?? '00:00') : null}
            onCancel={() => setPickingDue(false)}
            onDone={(d, hasTime) => {
              setDue({
                date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
                time: hasTime
                  ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
                  : null,
              });
              setPickingDue(false);
            }}
          />
        )}
      </div>
      {when && (
        <p className="text-xs text-muted-foreground">
          The reminder arrives in the bell, and as an alert on your device if you have turned alerts
          on.
        </p>
      )}
      <FormError error={save.error} />
      <div className="flex items-center justify-between gap-2">
        <span className="flex gap-2">{children}</span>
        <span className="flex gap-2">
          {onCancel && (
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button
            type="submit"
            variant={submitLabel === 'Save' ? 'save' : 'default'}
            disabled={!title.trim() || save.isPending}
          >
            {submitLabel}
          </Button>
        </span>
      </div>
    </form>
  );
}
