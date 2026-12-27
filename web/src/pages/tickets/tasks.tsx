import { PlusLabel } from '@/components/plus-label';
import type { PersonalTaskView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ListTodo, Plus } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { reminderLabel, TASKS_KEY } from '@/lib/reminders';
import { TaskEditor } from '@/pages/tasks/editor';
import { cn } from '@/lib/utils';

export { TASKS_KEY };

/** The grey New task button that opens the new task box. */
export function NewTaskButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" className={className} onClick={() => setOpen(true)}>
        <Plus /> New task
      </Button>
      {open && <TaskDialog onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * The person's own to-do list, under the Upcoming tickets: tick a task to mark it done, which
 * moves it to the bottom. Has its own scrolling area, so a long list doesn't push the page.
 */
export function TasksSection() {
  const queryClient = useQueryClient();
  const tasks = useQuery({
    queryKey: TASKS_KEY,
    queryFn: () => api<PersonalTaskView[]>('/my-tasks'),
  });
  const [editing, setEditing] = useState<PersonalTaskView | 'new' | null>(null);
  const toggle = useMutation({
    mutationFn: (task: PersonalTaskView) =>
      api<PersonalTaskView>(`/my-tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ done: task.doneAt === null }),
      }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      return queryClient.invalidateQueries({ queryKey: TASKS_KEY });
    },
  });
  const list = (tasks.data ?? []).filter((t) => !t.archived);
  const open = list.filter((t) => !t.doneAt);
  const done = list.filter((t) => t.doneAt);

  return (
    <div className="grid gap-2 border-t pt-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <ListTodo className="size-4" /> Tasks
          {open.length > 0 && (
            <span className="text-xs font-normal text-muted-foreground">{open.length} to do</span>
          )}
        </h3>
        <Button variant="ghost" size="icon" aria-label="New task" onClick={() => setEditing('new')}>
          <Plus />
        </Button>
      </div>
      {tasks.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : list.length === 0 ? (
        <p className="text-sm text-muted-foreground">No tasks. Add one with New task.</p>
      ) : (
        <ul className="grid max-h-72 gap-0.5 overflow-y-auto pr-1" aria-label="Tasks">
          {[...open, ...done].map((task) => {
            const due =
              task.remindAt && !task.doneAt
                ? {
                    text: reminderLabel(task.remindAt),
                    overdue: new Date(task.remindAt) < new Date(),
                  }
                : null;
            return (
              <li
                key={task.id}
                className="flex items-start gap-2 rounded-md px-1 py-1 hover:bg-accent/50"
              >
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0"
                  checked={task.doneAt !== null}
                  aria-label={
                    task.doneAt
                      ? `Mark “${task.title}” as not done`
                      : `Mark “${task.title}” as done`
                  }
                  onChange={() => toggle.mutate(task)}
                />
                <button
                  type="button"
                  className="grid min-w-0 flex-1 text-left text-sm"
                  onClick={() => setEditing(task)}
                >
                  <span
                    className={cn(
                      'break-words',
                      task.doneAt && 'text-muted-foreground line-through',
                    )}
                  >
                    {task.title}
                  </span>
                  {due && (
                    <span
                      className={cn(
                        'text-xs',
                        due.overdue ? 'text-destructive' : 'text-muted-foreground',
                      )}
                    >
                      {due.text}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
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

/** Adds a task, or edits or deletes one. */
export function TaskDialog({
  task,
  onClose,
  initialDue,
}: {
  task?: PersonalTaskView;
  onClose: () => void;
  initialDue?: { date: string; time: string | null };
}) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api<void>(`/my-tasks/${task!.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: TASKS_KEY });
      void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      onClose();
    },
  });
  return (
    <Dialog title={task ? 'Edit task' : 'New task'} onClose={onClose}>
      <div className="grid gap-2">
        <TaskEditor
          task={task}
          initialDue={initialDue}
          onSaved={onClose}
          submitLabel={task ? 'Save' : <PlusLabel>task</PlusLabel>}
        >
          {task && (
            <Button
              type="button"
              variant="ghost"
              className="text-destructive"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              Delete task
            </Button>
          )}
        </TaskEditor>
        <FormError error={remove.error} />
      </div>
    </Dialog>
  );
}
