import type { PersonalTaskView } from '@supportmain/shared';

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * When a task is wanted: its due date (and time, if it has one), otherwise its reminder.
 * A due date with no time means the end of that day.
 */
export function wantedAt(task: PersonalTaskView): { day: string; at: Date } | null {
  if (task.dueDate) {
    const at = new Date(`${task.dueDate}T${task.dueTime ?? '23:59'}:00`);
    return { day: task.dueDate, at };
  }
  if (task.remindAt) {
    const at = new Date(task.remindAt);
    return { day: dayOf(at), at };
  }
  return null;
}

export interface TaskGroups {
  overdue: PersonalTaskView[];
  today: PersonalTaskView[];
  upcoming: PersonalTaskView[];
  undated: PersonalTaskView[];
}

/**
 * Splits open tasks: everything overdue from any day
 * comes first, then today's, then tomorrow onward, then tasks with no date. Each group has
 * the soonest first.
 */
export function groupTasks(open: readonly PersonalTaskView[], now: Date): TaskGroups {
  const groups: TaskGroups = { overdue: [], today: [], upcoming: [], undated: [] };
  const today = dayOf(now);
  const when = new Map(open.map((t) => [t.id, wantedAt(t)]));
  for (const task of open) {
    const w = when.get(task.id) ?? null;
    if (!w) groups.undated.push(task);
    else if (w.day < today || (w.day === today && w.at < now)) groups.overdue.push(task);
    else if (w.day === today) groups.today.push(task);
    else groups.upcoming.push(task);
  }
  const soonest = (a: PersonalTaskView, b: PersonalTaskView) =>
    when.get(a.id)!.at.getTime() - when.get(b.id)!.at.getTime();
  groups.overdue.sort(soonest);
  groups.today.sort(soonest);
  groups.upcoming.sort(soonest);
  return groups;
}
