import type { HomeWidget } from '@supportmain/shared';
import { ChevronLeft, ChevronRight, GripVertical, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { cn } from '@/lib/utils';
import {
  BLOCK_H,
  BLOCK_W,
  clampSize,
  columnsFor,
  dropOnFreeSpot,
  GAP,
  moveWidget,
  placeWidgets,
  resizedBy,
  spanSize,
  type Placed,
} from './blocks';
import { moduleById } from './modules';

/** The number of columns that fit in an element's width, kept up to date as it resizes. */
function useColumns(ref: React.RefObject<HTMLElement | null>): number {
  const [columns, setColumns] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setColumns(columnsFor(el.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return columns;
}

/**
 * The Home dashboard: widgets flow from the top left, left to right, in fixed-size blocks,
 * and the whole grid is centred. In edit mode each widget can be dragged by its title to a new
 * place, resized from its bottom-right corner (or with the arrow keys on the corner) and removed.
 */
export function HomeGrid({
  widgets,
  editing,
  onChange,
}: {
  widgets: HomeWidget[];
  editing: boolean;
  onChange: (widgets: HomeWidget[]) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const columns = useColumns(box);
  const frames = useRef(new Map<string, HTMLElement>());
  const gridEl = useRef<HTMLDivElement>(null);
  // A move is only live for the column count it started with: if the window changes the
  // number of columns mid-drag the outline would be for the old grid, so the drag just ends.
  const [dragState, setDragging] = useState<{ id: string; columns: number } | null>(null);
  const dragging = dragState && dragState.columns === columns ? dragState.id : null;
  // Always the newest list, so a drag in progress never works from an old one.
  const latest = useRef(widgets);
  useEffect(() => {
    latest.current = widgets;
  }, [widgets]);

  const placed = placeWidgets(widgets, columns);
  const apply = (next: HomeWidget[]) => {
    latest.current = next;
    onChange(next);
  };

  // The outline of where a drag or resize would land, in whole blocks, shown until it is
  // dropped (Escape or a cancelled pointer drops nothing).
  const [ghost, setGhost] = useState<Placed | null>(null);
  const columnsNow = useRef(columns);
  useEffect(() => {
    columnsNow.current = columns;
  }, [columns]);

  // Moving: the widget stays where it is and the outline follows the pointer. Over a free spot
  // that is snapped against another widget the outline shows that spot and a drop pins the
  // widget there; over another widget it takes that widget's place in the order and the rest
  // flow round it. It only moves on drop.
  useEffect(() => {
    if (!dragging) return;
    const from = latest.current.findIndex((w) => w.id === dragging);
    let next: HomeWidget[] | null = null;
    // Which block of the widget was grabbed, so the outline lines up with where it was picked up.
    const start = placeWidgets(latest.current, columnsNow.current).find((p) => p.id === dragging)!;
    let grab: { col: number; row: number } | null = null;
    const cellAt = (e: { clientX: number; clientY: number }) => {
      const rect = gridEl.current!.getBoundingClientRect();
      const gridWidth = columnsNow.current * BLOCK_W + (columnsNow.current - 1) * GAP;
      const left = rect.left + (rect.width - gridWidth) / 2;
      return {
        col: Math.floor((e.clientX - left) / (BLOCK_W + GAP)),
        row: Math.floor((e.clientY - rect.top) / (BLOCK_H + GAP)),
      };
    };
    const outline = () => {
      if (!next) return setGhost(null);
      setGhost(placeWidgets(next, columnsNow.current).find((p) => p.id === dragging) ?? null);
    };
    const move = (e: globalThis.PointerEvent) => {
      const list = latest.current;
      const cell = cellAt(e);
      grab ??= { col: cell.col - start.col, row: cell.row - start.row };
      const free = dropOnFreeSpot(
        list,
        dragging as HomeWidget['id'],
        cell.col - grab.col,
        cell.row - grab.row,
        columnsNow.current,
      );
      if (free) {
        next = free;
        return outline();
      }
      const over = list.findIndex(
        (w) =>
          w.id !== dragging &&
          (() => {
            const r = frames.current.get(w.id)?.getBoundingClientRect();
            return (
              !!r &&
              e.clientX >= r.left &&
              e.clientX <= r.right &&
              e.clientY >= r.top &&
              e.clientY <= r.bottom
            );
          })(),
      );
      next = over >= 0 ? moveWidget(list, from, over) : null;
      outline();
    };
    const end = (drop: boolean) => {
      if (drop && next) apply(next);
      setDragging(null);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') end(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key);
      setGhost(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging]);

  // A resize in progress is dropped (and its listeners removed) if the page goes away.
  const stopResize = useRef<((drop: boolean) => void) | null>(null);
  useEffect(() => () => stopResize.current?.(false), []);

  // Likewise a resize in progress is cancelled when the number of columns changes.
  useEffect(() => {
    stopResize.current?.(false);
  }, [columns]);

  const startMove = (id: string, e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    setDragging({ id, columns });
  };

  // Resizing: the outline shows the new size (and where the widget then sits) as the pointer
  // moves; the widget itself changes on drop.
  const startResize = (w: HomeWidget, e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const mod = moduleById(w.id);
    const origin = { x: e.clientX, y: e.clientY, w: w.w, h: w.h };
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    let size = { w: w.w, h: w.h };
    const showSize = () => {
      const resized = latest.current.map((x) => (x.id === w.id ? { ...x, ...size } : x));
      setGhost(placeWidgets(resized, columnsNow.current).find((p) => p.id === w.id)!);
    };
    showSize();
    const onMove = (m: globalThis.PointerEvent) => {
      const next = resizedBy(origin, m.clientX - origin.x, m.clientY - origin.y, mod);
      if (next.w !== size.w || next.h !== size.h) {
        size = next;
        showSize();
      }
    };
    const stop = (drop: boolean) => {
      stopResize.current = null;
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
      setGhost(null);
      const list = latest.current;
      if (drop && (size.w !== w.w || size.h !== w.h)) {
        apply(list.map((x) => (x.id === w.id ? { ...x, ...size } : x)));
      }
    };
    stopResize.current = stop;
    const onUp = () => stop(true);
    const onCancel = () => stop(false);
    const onKey = (k: KeyboardEvent) => {
      if (k.key === 'Escape') stop(false);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
  };

  const resizeByKey = (w: HomeWidget, key: string): boolean => {
    const delta: Record<string, [number, number]> = {
      ArrowRight: [1, 0],
      ArrowLeft: [-1, 0],
      ArrowDown: [0, 1],
      ArrowUp: [0, -1],
    };
    const d = delta[key];
    // While the mouse is resizing, the arrow keys must not fight the drag.
    if (!d || stopResize.current) return false;
    const size = clampSize(w.w + d[0], w.h + d[1], moduleById(w.id));
    apply(latest.current.map((x) => (x.id === w.id ? { ...x, ...size } : x)));
    return true;
  };

  return (
    <div ref={box} tabIndex={-1} className="w-full min-w-0 outline-none">
      <div
        ref={gridEl}
        className="relative grid"
        style={{
          gridTemplateColumns: `repeat(${columns}, ${BLOCK_W}px)`,
          gridAutoRows: `${BLOCK_H}px`,
          gap: `${GAP}px`,
          justifyContent: 'center',
        }}
      >
        {ghost && (
          <div
            aria-hidden
            data-testid="snap-outline"
            className="pointer-events-none absolute z-20 rounded-lg border-2 border-dashed border-teal-600 bg-teal-500/20"
            style={{
              left: `calc(50% - ${(columns * BLOCK_W + (columns - 1) * GAP) / 2}px + ${ghost.col * (BLOCK_W + GAP)}px)`,
              top: ghost.row * (BLOCK_H + GAP),
              ...spanSize(ghost.w, ghost.h),
            }}
          />
        )}
        {widgets.map((w, i) => {
          const mod = moduleById(w.id);
          const Icon = mod.icon;
          return (
            <section
              key={w.id}
              ref={(el) => {
                if (el) frames.current.set(w.id, el);
                else frames.current.delete(w.id);
              }}
              aria-label={mod.title}
              style={{
                gridColumn: `${placed[i]!.col + 1} / span ${placed[i]!.w}`,
                gridRow: `${placed[i]!.row + 1} / span ${placed[i]!.h}`,
              }}
              className={cn(
                'relative flex min-h-0 min-w-0 flex-col rounded-lg border bg-card text-card-foreground',
                editing && 'border-dashed border-primary/60',
                dragging === w.id && 'opacity-70 ring-2 ring-primary',
              )}
            >
              <header
                className={cn(
                  'flex shrink-0 items-center gap-2 border-b px-2 py-2',
                  editing && 'cursor-grab touch-none select-none active:cursor-grabbing',
                )}
                onPointerDown={editing ? (e) => startMove(w.id, e) : undefined}
              >
                {editing && <GripVertical className="size-4 text-muted-foreground" aria-hidden />}
                <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{mod.title}</h2>
                {editing && (
                  <span className="flex items-center" onPointerDown={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      aria-label={`Move ${mod.title} earlier`}
                      disabled={i === 0}
                      className="rounded p-0.5 hover:bg-accent disabled:opacity-30"
                      onClick={() => apply(moveWidget(widgets, i, i - 1))}
                    >
                      <ChevronLeft className="size-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${mod.title} later`}
                      disabled={i === widgets.length - 1}
                      className="rounded p-0.5 hover:bg-accent disabled:opacity-30"
                      onClick={() => apply(moveWidget(widgets, i, i + 1))}
                    >
                      <ChevronRight className="size-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${mod.title}`}
                      className="rounded p-0.5 hover:bg-accent"
                      onClick={() => {
                        apply(widgets.filter((x) => x.id !== w.id));
                        // Keep keyboard users in the grid rather than back at the top.
                        box.current?.focus();
                      }}
                    >
                      <X className="size-4" />
                    </button>
                  </span>
                )}
              </header>
              <div
                inert={editing ? true : undefined}
                className={cn('min-h-0 flex-1 overflow-auto p-2', editing && 'pointer-events-none')}
              >
                <mod.Body w={w.w} h={w.h} />
              </div>
              {editing && (mod.minW < mod.maxW || mod.minH < mod.maxH) && (
                <button
                  type="button"
                  aria-label={`Resize ${mod.title}: ${w.w} by ${w.h} blocks. Use the arrow keys.`}
                  className="absolute right-0 bottom-0 size-5 cursor-nwse-resize touch-none rounded-tl-md border-t border-l bg-primary/20 hover:bg-primary/40"
                  onPointerDown={(e) => startResize(w, e)}
                  onKeyDown={(e) => {
                    if (resizeByKey(w, e.key)) e.preventDefault();
                  }}
                />
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
