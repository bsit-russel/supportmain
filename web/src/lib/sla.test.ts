import type { TicketSlaClock, TicketView } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { formatMinutes, headlineClock, priorityNote, slaLevel } from './sla';

const clock = (patch: Partial<TicketSlaClock>): TicketSlaClock => ({
  state: 'running',
  targetMinutes: 240,
  dueAt: '2026-12-17T12:00:00Z',
  amberAt: '2026-12-17T11:12:00Z',
  redAt: '2026-12-17T11:36:00Z',
  leftMinutes: 120,
  ...patch,
});
const at = (s: string) => Date.parse(s);

describe('slaLevel', () => {
  it('goes green, amber, red, then breached as the times pass', () => {
    expect(slaLevel(clock({}), at('2026-12-17T10:00:00Z'))).toBe('ok');
    expect(slaLevel(clock({}), at('2026-12-17T11:12:00Z'))).toBe('amber');
    expect(slaLevel(clock({}), at('2026-12-17T11:36:00Z'))).toBe('red');
    expect(slaLevel(clock({}), at('2026-12-17T12:00:00Z'))).toBe('breached');
  });

  it('greys out a paused clock but keeps showing a breach that already happened', () => {
    const paused = clock({ state: 'paused', dueAt: null, amberAt: null, redAt: null });
    expect(slaLevel(paused, at('2026-12-17T20:00:00Z'))).toBe('paused');
    expect(slaLevel({ ...paused, dueAt: '2026-12-17T09:00:00Z' }, at('2026-12-17T20:00:00Z'))).toBe(
      'breached',
    );
  });

  it('reports finished clocks as met or missed', () => {
    expect(slaLevel(clock({ state: 'met', dueAt: null }), Date.now())).toBe('met');
    expect(slaLevel(clock({ state: 'late', dueAt: null }), Date.now())).toBe('late');
  });
});

describe('headlineClock', () => {
  const sla = (response: TicketSlaClock, resolution: TicketSlaClock) => ({
    always: false,
    response,
    resolution,
  });
  it('shows the first response until it is given, then the resolution', () => {
    const r = clock({ state: 'running' });
    const done = clock({ state: 'met', dueAt: null });
    const res = clock({ targetMinutes: 960 });
    expect(headlineClock(sla(r, res)).which).toBe('response');
    expect(headlineClock(sla(done, res)).which).toBe('resolution');
  });
});

describe('formatMinutes', () => {
  it('writes hours and minutes', () => {
    expect(formatMinutes(45)).toBe('45 min');
    expect(formatMinutes(240)).toBe('4 h');
    expect(formatMinutes(90)).toBe('1 h 30 min');
  });
});

describe('priorityNote', () => {
  const ticket = (over: Partial<TicketSlaClock>, status = 'open') =>
    ({
      status,
      sla: { response: clock({ state: 'met' }), resolution: clock(over) },
    }) as unknown as TicketView;
  const now = at('2026-12-17T10:00:00Z');
  it('shows the time left', () => {
    expect(priorityNote(ticket({ leftMinutes: 317 }), now)?.text).toBe('5h 17m left');
  });
  it('shows how long ago a deadline passed', () => {
    const n = priorityNote(ticket({ dueAt: '2026-12-17T08:40:00Z', leftMinutes: -80 }), now);
    expect(n).toEqual({ text: 'breached 1h 20m ago', level: 'breached' });
  });
  it('shows paused, and nothing for finished or cancelled', () => {
    expect(priorityNote(ticket({ state: 'paused', leftMinutes: 90 }), now)?.text).toBe('paused');
    expect(priorityNote(ticket({ state: 'met' }), now)).toBeNull();
    expect(priorityNote(ticket({ leftMinutes: 5 }, 'cancelled'), now)).toBeNull();
  });
});
