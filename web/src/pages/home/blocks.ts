import type { HomeModuleId, HomeWidget } from '@supportmain/shared';

/**
 * The Home dashboard is a grid of fixed-size blocks:
 * the blocks never stretch, only the number of columns changes
 * with the width, so the page looks the same on every device apart from how many fit. The
 * grid is centred. 6 columns fit at 1080p, 8 at 1440p and 13 at 4k with the sidebar open.
 */
export const BLOCK_W = 270;
export const BLOCK_H = 256;
export const GAP = 8;

/** How many whole columns fit in a width (always at least one). */
export function columnsFor(width: number): number {
  return Math.max(1, Math.floor((width + GAP) / (BLOCK_W + GAP)));
}

/** The pixel size of a widget that is w by h blocks, gaps included. */
export function spanSize(w: number, h: number): { width: number; height: number } {
  return { width: w * BLOCK_W + (w - 1) * GAP, height: h * BLOCK_H + (h - 1) * GAP };
}

/** Where a widget sits in the grid, in whole blocks counted from the top left (from 0). */
export interface Placed {
  id: HomeModuleId;
  col: number;
  row: number;
  /** Blocks wide, as shown (never more than the columns there are). */
  w: number;
  h: number;
}

/**
 * Works out where each widget lands.
 *
 * A widget without a saved spot flows like before: in order from the top left, each in the first
 * free spot at or after the one before it, wrapping to the next row. A widget with a saved spot
 * (`col`, `row`, set by dropping it on a free place in edit mode) sits there, provided it is
 * still on the screen, overlaps nothing and is snapped against another widget (never alone). One
 * that no longer qualifies (a narrower screen, a neighbour removed, a resize) flows like the
 * others, and its saved spot is kept for when it fits again. Used for the page and the outline.
 */
export function placeWidgets(widgets: HomeWidget[], columns: number): Placed[] {
  const loose = new Set<number>();
  for (let guard = 0; guard <= widgets.length; guard++) {
    const placed = layOut(widgets, columns, loose);
    // A pinned widget that touches nothing is not allowed to float: let it flow, then check again.
    const lonely = placed.findIndex(
      (p, i) =>
        !loose.has(i) &&
        isPinned(widgets[i]!) &&
        (placed.length === 1 || !touchesAny(p, placed, i)),
    );
    if (lonely < 0) return placed;
    loose.add(lonely);
  }
  return layOut(widgets, columns, loose);
}

const isPinned = (w: HomeWidget): boolean => w.col !== undefined && w.row !== undefined;

const overlaps = (a: Placed, b: Placed): boolean =>
  a.col < b.col + b.w && b.col < a.col + a.w && a.row < b.row + b.h && b.row < a.row + a.h;

/** Whether two placed widgets share part of an edge (corners alone do not count). */
function adjacent(a: Placed, b: Placed): boolean {
  const sideBySide =
    (a.col + a.w === b.col || b.col + b.w === a.col) && a.row < b.row + b.h && b.row < a.row + a.h;
  const stacked =
    (a.row + a.h === b.row || b.row + b.h === a.row) && a.col < b.col + b.w && b.col < a.col + a.w;
  return sideBySide || stacked;
}

function touchesAny(p: Placed, all: Placed[], self: number): boolean {
  return all.some((o, i) => i !== self && adjacent(p, o));
}

function layOut(widgets: HomeWidget[], columns: number, loose: Set<number>): Placed[] {
  const taken = new Set<string>();
  const out: (Placed | null)[] = widgets.map(() => null);
  const free = (row: number, col: number, w: number, h: number) => {
    for (let r = row; r < row + h; r++) {
      for (let c = col; c < col + w; c++) if (taken.has(`${r},${c}`)) return false;
    }
    return true;
  };
  const take = (i: number, col: number, row: number, w: number, h: number) => {
    for (let r = row; r < row + h; r++) {
      for (let c = col; c < col + w; c++) taken.add(`${r},${c}`);
    }
    out[i] = { id: widgets[i]!.id, col, row, w, h };
  };
  // Saved spots first, so the flowing widgets go round them.
  widgets.forEach((widget, i) => {
    if (loose.has(i) || !isPinned(widget)) return;
    const w = shownWidth(widget.w, columns);
    const col = widget.col!;
    const row = widget.row!;
    if (col + w <= columns && free(row, col, w, widget.h)) take(i, col, row, w, widget.h);
  });
  let row = 0;
  let col = 0;
  widgets.forEach((widget, i) => {
    if (out[i]) return;
    const w = shownWidth(widget.w, columns);
    const h = widget.h;
    while (col + w > columns || !free(row, col, w, h)) {
      col++;
      if (col + w > columns) {
        col = 0;
        row++;
      }
    }
    take(i, col, row, w, h);
  });
  return out as Placed[];
}

/**
 * Drops a widget on a free spot of the grid: the list to save, with every widget pinned where it
 * is now and this one at (col, row), or null when that spot is off the grid, overlaps another
 * widget or is not snapped against one.
 */
export function dropOnFreeSpot(
  widgets: HomeWidget[],
  id: HomeModuleId,
  col: number,
  row: number,
  columns: number,
): HomeWidget[] | null {
  const now = placeWidgets(widgets, columns);
  const me = now.find((p) => p.id === id);
  if (!me || col < 0 || row < 0 || col + me.w > columns) return null;
  // Dropping it back where it already is changes nothing (and must not pin the whole layout).
  if (me.col === col && me.row === row) return null;
  const target: Placed = { ...me, col, row };
  const others = now.filter((p) => p.id !== id);
  if (others.some((o) => overlaps(target, o))) return null;
  if (others.length > 0 && !others.some((o) => adjacent(target, o))) return null;
  return widgets.map((w) => {
    const p = w.id === id ? target : now.find((q) => q.id === w.id)!;
    return { ...w, col: p.col, row: p.row };
  });
}

/** A widget never shows wider than the screen: the saved size stays as it was. */
export function shownWidth(w: number, columns: number): number {
  return Math.min(w, columns);
}

export interface SizeLimits {
  minW: number;
  minH: number;
  maxW: number;
  maxH: number;
}

export function clampSize(w: number, h: number, limits: SizeLimits): { w: number; h: number } {
  return {
    w: Math.min(limits.maxW, Math.max(limits.minW, w)),
    h: Math.min(limits.maxH, Math.max(limits.minH, h)),
  };
}

/** A resize drag: the pointer has moved dx, dy pixels from where it started. */
export function resizedBy(
  start: { w: number; h: number },
  dx: number,
  dy: number,
  limits: SizeLimits,
): { w: number; h: number } {
  return clampSize(
    start.w + Math.round(dx / (BLOCK_W + GAP)),
    start.h + Math.round(dy / (BLOCK_H + GAP)),
    limits,
  );
}

/**
 * Moves one widget to a new place in the order. Everything goes back to flowing in that order
 * (saved spots are dropped), so the move always has a visible effect.
 */
export function moveWidget(widgets: HomeWidget[], from: number, to: number): HomeWidget[] {
  if (from === to || from < 0 || to < 0 || from >= widgets.length || to >= widgets.length) {
    return widgets;
  }
  const next = widgets.map((w) => ({ id: w.id, w: w.w, h: w.h }));
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** Good morning before 12:00, afternoon until 18:00, then evening (the browser's clock). */
export function greetingFor(now: Date): string {
  const hour = now.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

/** The first word of a display name, for the greeting. */
export function firstName(displayName: string): string {
  return displayName.trim().split(/\s+/)[0] ?? displayName;
}

/**
 * The layout everyone starts from, in order; people only get the ones they may use. Admins
 * get the audit log too. (A per-person copy is saved the first time they edit.)
 */
export const DEFAULT_ORDER: HomeWidget[] = [
  { id: 'upcoming', w: 2, h: 2 },
  { id: 'my-tickets', w: 2, h: 2 },
  { id: 'ticket-counts', w: 1, h: 1 },
  { id: 'pool', w: 1, h: 1 },
  { id: 'audit', w: 3, h: 2 },
];

/** What to place now: the saved layout, or the defaults, limited to what the person may use. */
export function layoutFor(
  saved: HomeWidget[] | null,
  available: (id: HomeModuleId) => boolean,
): HomeWidget[] {
  return (saved ?? DEFAULT_ORDER).filter((w) => available(w.id));
}

/**
 * The widgets to save after editing: the ones on screen, then any saved ones this person
 * cannot use right now (kept, so they come back if the access does).
 */
export function mergeForSave(
  edited: HomeWidget[],
  saved: HomeWidget[] | null,
  available: (id: HomeModuleId) => boolean,
): HomeWidget[] {
  const hidden = (saved ?? []).filter((w) => !available(w.id));
  return [...edited, ...hidden];
}
