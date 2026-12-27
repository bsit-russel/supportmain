import type { HomeWidget } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import {
  BLOCK_W,
  columnsFor,
  DEFAULT_ORDER,
  dropOnFreeSpot,
  firstName,
  GAP,
  greetingFor,
  layoutFor,
  mergeForSave,
  moveWidget,
  placeWidgets,
  resizedBy,
  shownWidth,
  spanSize,
} from './blocks';

const SIDEBAR = 176;
/** Room for the page's side padding and a scrollbar. */
const MARGINS = 32 + 15;
const content = (screen: number) => screen - SIDEBAR - MARGINS;

describe('columns', () => {
  it('fit 6 at 1080p, 8 at 1440p and 13 at 4k with the sidebar open', () => {
    expect(columnsFor(content(1920))).toBe(6);
    expect(columnsFor(content(2560))).toBe(8);
    expect(columnsFor(content(3840))).toBe(13);
  });

  it('is a whole number of blocks and always at least one', () => {
    expect(columnsFor(6 * BLOCK_W + 5 * GAP)).toBe(6);
    expect(columnsFor(6 * BLOCK_W + 5 * GAP - 1)).toBe(5);
    expect(columnsFor(100)).toBe(1);
    expect(columnsFor(0)).toBe(1);
  });

  it('sizes a widget in whole blocks plus the gaps between them', () => {
    expect(spanSize(1, 1)).toEqual({ width: 270, height: 256 });
    expect(spanSize(2, 2)).toEqual({ width: 548, height: 520 });
  });

  it('shrinks a wide widget to fit without changing the saved size', () => {
    expect(shownWidth(4, 2)).toBe(2);
    expect(shownWidth(2, 6)).toBe(2);
  });
});

describe('resizing and moving', () => {
  const limits = { minW: 2, minH: 2, maxW: 4, maxH: 4 };
  it('snaps a drag to whole blocks within the limits', () => {
    expect(resizedBy({ w: 2, h: 2 }, 100, 0, limits)).toEqual({ w: 2, h: 2 });
    expect(resizedBy({ w: 2, h: 2 }, 150, 150, limits)).toEqual({ w: 3, h: 3 });
    expect(resizedBy({ w: 2, h: 2 }, 5000, 5000, limits)).toEqual({ w: 4, h: 4 });
    expect(resizedBy({ w: 2, h: 2 }, -5000, -5000, limits)).toEqual({ w: 2, h: 2 });
  });

  it('moves a widget to a new place in the order', () => {
    const list = DEFAULT_ORDER.slice(0, 3);
    expect(moveWidget(list, 0, 2).map((w) => w.id)).toEqual([
      'my-tickets',
      'ticket-counts',
      'upcoming',
    ]);
    expect(moveWidget(list, 1, 1)).toBe(list);
    expect(moveWidget(list, 0, 9)).toBe(list);
  });
});

describe('greeting', () => {
  it('follows the time of day on the browser clock', () => {
    const at = (h: number, m = 0) => new Date(2026, 11, 17, h, m);
    expect(greetingFor(at(0))).toBe('Good morning');
    expect(greetingFor(at(11, 59))).toBe('Good morning');
    expect(greetingFor(at(12))).toBe('Good afternoon');
    expect(greetingFor(at(17, 59))).toBe('Good afternoon');
    expect(greetingFor(at(18))).toBe('Good evening');
    expect(greetingFor(at(23, 59))).toBe('Good evening');
  });

  it('uses the first word of the name', () => {
    expect(firstName('Alex G')).toBe('Alex');
    expect(firstName('  Naledi  ')).toBe('Naledi');
  });
});

describe('what is placed', () => {
  const only =
    (...ids: string[]) =>
    (id: string) =>
      ids.includes(id);
  it('gives the default to someone with no saved layout, limited to what they may use', () => {
    expect(layoutFor(null, only('ticket-counts', 'upcoming')).map((w) => w.id)).toEqual([
      'upcoming',
      'ticket-counts',
    ]);
  });

  it('uses the saved layout and drops modules the person has since lost', () => {
    const saved = [
      { id: 'audit' as const, w: 3, h: 2 },
      { id: 'ticket-counts' as const, w: 2, h: 1 },
    ];
    expect(layoutFor(saved, only('ticket-counts'))).toEqual([saved[1]]);
  });

  it('keeps modules the person cannot use right now when saving', () => {
    const saved = [
      { id: 'audit' as const, w: 3, h: 2 },
      { id: 'ticket-counts' as const, w: 2, h: 1 },
    ];
    const edited = [{ id: 'ticket-counts' as const, w: 3, h: 2 }];
    expect(mergeForSave(edited, saved, only('ticket-counts'))).toEqual([edited[0], saved[0]]);
  });
});

describe('placing widgets like the page grid', () => {
  const w = (id: string, ww: number, h: number) => ({ id: id as 'upcoming', w: ww, h });
  const at = (list: ReturnType<typeof placeWidgets>) =>
    list.map((p) => [p.id, p.col, p.row, p.w, p.h]);

  it('flows from the top left, left to right, and wraps', () => {
    const list = [w('upcoming', 2, 2), w('my-tickets', 2, 2), w('ticket-counts', 2, 1)];
    expect(at(placeWidgets(list, 4))).toEqual([
      ['upcoming', 0, 0, 2, 2],
      ['my-tickets', 2, 0, 2, 2],
      ['ticket-counts', 0, 2, 2, 1],
    ]);
  });

  it('puts a widget that does not fit the rest of the row on the next row', () => {
    const list = [w('upcoming', 2, 1), w('audit', 3, 1), w('pool', 1, 1)];
    expect(at(placeWidgets(list, 4))).toEqual([
      ['upcoming', 0, 0, 2, 1],
      ['audit', 0, 1, 3, 1],
      ['pool', 3, 1, 1, 1],
    ]);
  });

  it('fits a widget beside a tall one and shrinks one wider than the screen', () => {
    const list = [w('upcoming', 1, 2), w('my-tickets', 1, 1), w('pool', 1, 1), w('audit', 5, 1)];
    expect(at(placeWidgets(list, 2))).toEqual([
      ['upcoming', 0, 0, 1, 2],
      ['my-tickets', 1, 0, 1, 1],
      ['pool', 1, 1, 1, 1],
      ['audit', 0, 2, 2, 1],
    ]);
  });
});

describe('free placement', () => {
  const w = (id: string, ww: number, h: number, col?: number, row?: number) =>
    ({ id, w: ww, h, ...(col === undefined ? {} : { col, row }) }) as HomeWidget;

  it('keeps a saved spot that touches another widget', () => {
    const placed = placeWidgets([w('upcoming', 2, 2), w('clock', 1, 1, 2, 1)], 6);
    expect(placed[1]).toMatchObject({ col: 2, row: 1 });
  });

  it('lets a widget that floats alone flow back next to the others', () => {
    const placed = placeWidgets([w('upcoming', 2, 2), w('clock', 1, 1, 4, 0)], 6);
    expect(placed[1]).toMatchObject({ col: 2, row: 0 });
  });

  it('flows a saved spot that overlaps, or that no longer fits the columns', () => {
    const overlap = placeWidgets([w('upcoming', 2, 2, 0, 0), w('clock', 1, 1, 1, 1)], 6);
    expect(overlap[1]).toMatchObject({ col: 2, row: 0 });
    const narrow = placeWidgets([w('upcoming', 2, 2, 0, 0), w('clock', 2, 1, 2, 0)], 3);
    expect(narrow[1]).toMatchObject({ col: 0, row: 2 });
  });

  it('flows the rest around saved spots', () => {
    const placed = placeWidgets([w('upcoming', 2, 1), w('clock', 1, 1, 2, 0), w('timer', 1, 1)], 6);
    expect(placed.map((p) => [p.col, p.row])).toEqual([
      [0, 0],
      [2, 0],
      [3, 0],
    ]);
  });

  it('keeps a group together when the widget beside it is removed', () => {
    const before = [w('upcoming', 2, 2, 0, 0), w('timer', 1, 1, 2, 1), w('clock', 1, 1, 3, 1)];
    expect(placeWidgets(before, 6).map((p) => p.col)).toEqual([0, 2, 3]);
    const after = before.filter((x) => x.id !== 'upcoming');
    // timer and clock still touch each other, so they stay as a group
    expect(placeWidgets(after, 6).map((p) => [p.col, p.row])).toEqual([
      [2, 1],
      [3, 1],
    ]);
  });
});

describe('dropOnFreeSpot', () => {
  const list = [
    { id: 'upcoming', w: 2, h: 2 },
    { id: 'clock', w: 1, h: 1 },
  ] as HomeWidget[];

  it('pins everything where it is and the dragged widget at the new spot', () => {
    const next = dropOnFreeSpot(list, 'clock', 2, 1, 6)!;
    expect(next).toEqual([
      { id: 'upcoming', w: 2, h: 2, col: 0, row: 0 },
      { id: 'clock', w: 1, h: 1, col: 2, row: 1 },
    ]);
  });

  it('refuses a spot that floats alone, overlaps, or is off the grid', () => {
    expect(dropOnFreeSpot(list, 'clock', 4, 0, 6)).toBeNull();
    expect(dropOnFreeSpot(list, 'clock', 1, 1, 6)).toBeNull();
    expect(dropOnFreeSpot(list, 'clock', 6, 0, 6)).toBeNull();
    expect(dropOnFreeSpot(list, 'clock', -1, 0, 6)).toBeNull();
  });
});

describe('reordering a free layout', () => {
  it('hands everything back to the flow so the move shows', () => {
    const pinned = [
      { id: 'upcoming', w: 2, h: 1, col: 0, row: 0 },
      { id: 'clock', w: 1, h: 1, col: 2, row: 0 },
    ] as HomeWidget[];
    const moved = moveWidget(pinned, 0, 1);
    expect(moved.map((w) => w.id)).toEqual(['clock', 'upcoming']);
    expect(moved.every((w) => w.col === undefined && w.row === undefined)).toBe(true);
    expect(placeWidgets(moved, 6).map((p) => p.col)).toEqual([0, 1]);
  });

  it('does not pin a widget dropped back where it was', () => {
    const list = [
      { id: 'upcoming', w: 2, h: 2 },
      { id: 'clock', w: 1, h: 1 },
    ] as HomeWidget[];
    expect(dropOnFreeSpot(list, 'clock', 2, 0, 6)).toBeNull();
  });

  it('lets a single remaining widget flow to the top left', () => {
    const only = [{ id: 'clock', w: 1, h: 1, col: 4, row: 3 }] as HomeWidget[];
    expect(placeWidgets(only, 6)[0]).toMatchObject({ col: 0, row: 0 });
  });
});
