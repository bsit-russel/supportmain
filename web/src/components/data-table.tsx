import { ArrowDown, ArrowUp, Columns3 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTablePreferences } from '@/lib/table-preferences';
import { cn } from '@/lib/utils';

export interface DataColumn<R> {
  key: string;
  /** The heading. */
  label: ReactNode;
  /** The heading as plain text, for the Columns list. */
  name: string;
  title?: string;
  /** How wide the column starts, compared with the others. */
  weight: number;
  right?: boolean;
  /** A column that can't be hidden. */
  required?: boolean;
  cell: (row: R) => ReactNode;
  footer?: ReactNode;
}

const MIN_PCT = 3;
/** The share of the page width that an actions column (such as Edit) keeps for itself. */
const TRAILING_PCT = 3;

/**
 * Widths for the columns shown, as percentages of the space the table sits in. They start by
 * filling it exactly; a column the person has made wider can push the total past 100, and the
 * table then scrolls sideways. The total never drops below `usable`, so there is no empty gap.
 */
export function columnWidths(
  keys: readonly string[],
  weights: Record<string, number>,
  saved: Record<string, number>,
  usable: number,
): Record<string, number> {
  const totalWeight = keys.reduce((n, k) => n + (weights[k] ?? 1), 0) || 1;
  const raw = keys.map((k) => saved[k] ?? ((weights[k] ?? 1) / totalWeight) * usable);
  const total = raw.reduce((n, w) => n + w, 0) || 1;
  const scale = total < usable ? usable / total : 1;
  return Object.fromEntries(keys.map((k, i) => [k, raw[i]! * scale]));
}

/**
 * Gives one column a width and leaves the others as they were. If the table would end up
 * narrower than the space it sits in, the others grow in proportion to fill it.
 */
export function resizeColumn(
  widths: Record<string, number>,
  key: string,
  pct: number,
  usable: number,
): Record<string, number> {
  const wanted = Math.max(pct, MIN_PCT);
  const others = Object.keys(widths).filter((k) => k !== key);
  const before = others.reduce((n, k) => n + widths[k]!, 0);
  const missing = usable - wanted - before;
  const scale = missing > 0 && before > 0 ? (usable - wanted) / before : 1;
  const next: Record<string, number> = { [key]: wanted };
  for (const k of others) next[k] = Math.max(MIN_PCT, widths[k]! * scale);
  return next;
}

/**
 * A wide data table: it fills the page, every column is a
 * percentage of the table so it works at any resolution, headings can be dragged wider or
 * narrower (double-click an edge to fit the longest entry), and the Columns button picks which
 * columns show. The choices are saved per person and table (`table_preferences`).
 */
export function DataTable<R>({
  tableKey,
  ariaLabel,
  columns,
  rows,
  rowKey,
  footer = false,
  empty,
  sort,
  trailing,
}: {
  tableKey: string;
  ariaLabel: string;
  columns: DataColumn<R>[];
  rows: R[];
  rowKey: (row: R, index: number) => string;
  footer?: boolean;
  /** Shown in place of the rows when there are none; leave out to show nothing. */
  empty?: string | null;
  sort?: { key: string; descending: boolean; onSort: (key: string) => void };
  /** An extra last column with its own heading text for screen readers, such as Edit. */
  trailing?: { label: string; cell: (row: R) => ReactNode };
}) {
  const { prefs, save } = useTablePreferences(tableKey);
  const table = useRef<HTMLTableElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<Record<string, number> | null>(null);
  const [menu, setMenu] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const shown = columns.filter((c) => c.required || !prefs.hidden.includes(c.key));
  const usable = 100;
  const keys = shown.map((c) => c.key);
  const weights = Object.fromEntries(columns.map((c) => [c.key, c.weight]));
  const base = columnWidths(keys, weights, prefs.widths, usable);
  const widths = live ?? base;
  const columnsTotal = Object.values(widths).reduce((n, w) => n + w, 0);
  const tableTotal = columnsTotal + (trailing ? TRAILING_PCT : 0);
  /** A column's width as a share of the table itself, which is `tableTotal` per cent of the page. */
  const share = (pct: number) => `${(pct / tableTotal) * 100}%`;

  useEffect(() => {
    if (!menu) return;
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [menu]);

  const startResize = (key: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const tableWidth = scroller.current?.clientWidth || 1;
    const startX = e.clientX;
    const start = base[key]!;
    let latest = base;
    const move = (m: MouseEvent) => {
      latest = resizeColumn(base, key, start + ((m.clientX - startX) / tableWidth) * 100, usable);
      setLive(latest);
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      setLive(null);
      if (latest !== base) save({ hidden: prefs.hidden, widths: { ...prefs.widths, ...latest } });
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };

  /** Double-click on an edge: the column becomes just wide enough for its longest entry. */
  const fit = (key: string) => {
    const el = table.current;
    const tableWidth = scroller.current?.clientWidth;
    if (!el || !tableWidth) return;
    let longest = 0;
    for (const cell of el.querySelectorAll<HTMLElement>(`[data-col="${key}"] > .dt-cell`)) {
      const before = cell.style.cssText;
      cell.style.width = 'max-content';
      cell.style.whiteSpace = 'nowrap';
      longest = Math.max(longest, cell.getBoundingClientRect().width);
      cell.style.cssText = before;
    }
    if (!longest) return;
    // The cell's own padding and the grab handle come on top of the text.
    const next = resizeColumn(base, key, ((longest + 20) / tableWidth) * 100, usable);
    save({ hidden: prefs.hidden, widths: { ...prefs.widths, ...next } });
  };

  const toggle = (key: string) => {
    const hidden = prefs.hidden.includes(key)
      ? prefs.hidden.filter((k) => k !== key)
      : [...prefs.hidden, key];
    save({ hidden, widths: prefs.widths });
  };

  const colCount = shown.length + (trailing ? 1 : 0);

  return (
    <div className="grid gap-1.5">
      <div className="flex justify-end" ref={box}>
        <div className="relative">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md border px-2 py-2 text-sm hover:bg-accent"
            aria-haspopup="true"
            aria-expanded={menu}
            onClick={() => setMenu((o) => !o)}
          >
            <Columns3 className="size-4" aria-hidden /> Columns
          </button>
          {menu && (
            <div
              role="group"
              aria-label="Columns"
              className="field-surface absolute right-0 z-20 mt-1 max-h-80 w-56 overflow-auto rounded-md border bg-popover p-1 text-sm shadow-md"
            >
              {columns.map((c) => (
                <label
                  key={c.key}
                  className={cn(
                    'flex items-center gap-2 rounded px-2 py-1.5 hover:bg-accent',
                    c.required && 'opacity-60',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={c.required || !prefs.hidden.includes(c.key)}
                    disabled={c.required}
                    onChange={() => toggle(c.key)}
                  />
                  {c.name}
                </label>
              ))}
              <button
                type="button"
                className="mt-1 w-full rounded border-t px-2 py-1.5 text-left text-muted-foreground hover:bg-accent"
                onClick={() => {
                  save({ hidden: [], widths: {} });
                  setMenu(false);
                }}
              >
                Show all and reset widths
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="overflow-x-auto" ref={scroller}>
        <table
          ref={table}
          className="table-fixed text-sm"
          style={{ width: `${tableTotal}%` }}
          aria-label={ariaLabel}
        >
          <colgroup>
            {shown.map((c) => (
              <col key={c.key} style={{ width: share(widths[c.key]!) }} />
            ))}
            {trailing && <col style={{ width: share(TRAILING_PCT) }} />}
          </colgroup>
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              {shown.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  data-col={c.key}
                  title={c.title}
                  aria-sort={
                    sort?.key === c.key ? (sort.descending ? 'descending' : 'ascending') : undefined
                  }
                  className={cn(
                    'relative border-r py-2 pr-2 pl-2 align-bottom font-medium',
                    c.right && 'text-right',
                  )}
                >
                  <div className="dt-cell break-words">
                    {sort ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-left hover:text-foreground"
                        onClick={() => sort.onSort(c.key)}
                      >
                        {c.label}
                        {sort.key === c.key &&
                          (sort.descending ? (
                            <ArrowDown className="size-3.5 shrink-0" aria-hidden />
                          ) : (
                            <ArrowUp className="size-3.5 shrink-0" aria-hidden />
                          ))}
                      </button>
                    ) : (
                      c.label
                    )}
                  </div>
                  <span
                    aria-hidden="true"
                    data-resize={c.key}
                    onMouseDown={(e) => startResize(c.key, e)}
                    onDoubleClick={() => fit(c.key)}
                    className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-ring/60"
                  />
                </th>
              ))}
              {trailing && (
                <th scope="col" className="py-2">
                  <span className="sr-only">{trailing.label}</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={rowKey(r, i)}>
                {shown.map((c) => (
                  <td
                    key={c.key}
                    data-col={c.key}
                    className={cn('border-r py-2 pr-2 pl-2 align-top', c.right && 'text-right')}
                  >
                    <div className="dt-cell break-words">{c.cell(r)}</div>
                  </td>
                ))}
                {trailing && <td className="py-2 text-right align-top">{trailing.cell(r)}</td>}
              </tr>
            ))}
            {empty && rows.length === 0 && (
              <tr>
                <td colSpan={colCount} className="py-2.5 text-center text-muted-foreground">
                  {empty}
                </td>
              </tr>
            )}
          </tbody>
          {footer && rows.length > 0 && (
            <tfoot>
              <tr className="border-t font-semibold">
                {shown.map((c) => (
                  <td
                    key={c.key}
                    data-col={c.key}
                    className={cn('border-r py-2 pr-2 pl-2', c.right && 'text-right')}
                  >
                    <div className="dt-cell">{c.footer}</div>
                  </td>
                ))}
                {trailing && <td />}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
