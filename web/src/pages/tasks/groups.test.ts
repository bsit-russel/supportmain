import type { PersonalTaskView } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { groupTasks } from './groups';

const task = (id: string, over: Partial<PersonalTaskView>): PersonalTaskView =>
  ({
    id,
    title: id,
    dueDate: null,
    dueTime: null,
    remindAt: null,
    doneAt: null,
    ...over,
  }) as PersonalTaskView;

describe('task groups', () => {
  const now = new Date('2026-12-11T14:00:00');
  const ids = (list: PersonalTaskView[]) => list.map((t) => t.id);

  it('puts everything overdue first, then today, then upcoming, then no date', () => {
    const g = groupTasks(
      [
        task('later', { dueDate: '2026-12-14' }),
        task('tomorrow', { dueDate: '2026-12-12', dueTime: '09:00' }),
        task('today-late', { dueDate: '2026-12-11', dueTime: '17:00' }),
        task('today-no-time', { dueDate: '2026-12-11' }),
        task('today-passed', { dueDate: '2026-12-11', dueTime: '08:00' }),
        task('last-week', { dueDate: '2026-12-04' }),
        task('reminder-passed', { remindAt: '2026-12-11T10:00:00' }),
        task('reminder-tomorrow', { remindAt: '2026-12-12T08:00:00' }),
        task('nothing', {}),
      ],
      now,
    );
    expect(ids(g.overdue)).toEqual(['last-week', 'today-passed', 'reminder-passed']);
    expect(ids(g.today)).toEqual(['today-late', 'today-no-time']);
    expect(ids(g.upcoming)).toEqual(['reminder-tomorrow', 'tomorrow', 'later']);
    expect(ids(g.undated)).toEqual(['nothing']);
  });
});
