import type { SlaHours, SlaTarget, WorkItemPriority } from '@supportmain/shared';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { formatMinutes } from '@/lib/sla';
import { PRIORITY_LABELS } from '@/lib/tickets';

export const SLA_PRIORITIES: WorkItemPriority[] = ['urgent', 'high', 'medium', 'low'];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Shown Monday first; the week itself is Sunday first. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export const toTime = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
export const fromTime = (value: string): number | null => {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Seven days of opening hours, with a tick for public holidays being closed days. */
export function HoursEditor({
  value,
  onChange,
  disabled,
  name,
}: {
  value: SlaHours;
  onChange: (hours: SlaHours) => void;
  disabled?: boolean;
  /** Makes the labels unique when two editors share a page. */
  name: string;
}) {
  const setDay = (day: number, window: [number, number] | null) =>
    onChange({
      ...value,
      week: value.week.map((w, i) => (i === day ? window : w)),
    });
  return (
    <div className="grid gap-2">
      <table className="w-full max-w-md text-sm">
        <thead className="sr-only">
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Open</th>
            <th scope="col">From</th>
            <th scope="col">To</th>
          </tr>
        </thead>
        <tbody>
          {DAY_ORDER.map((day) => {
            const w = value.week[day] ?? null;
            const allDay = w !== null && w[0] === 0 && w[1] === 1440;
            return (
              <tr key={day} className="border-b last:border-0">
                <th scope="row" className="py-1.5 pr-2 text-left font-normal">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={w !== null}
                      disabled={disabled}
                      aria-label={`${name}: ${DAYS[day]} open`}
                      onChange={(e) => setDay(day, e.target.checked ? [480, 1020] : null)}
                    />
                    {DAYS[day]}
                  </label>
                </th>
                <td className="py-1.5">
                  {w === null ? (
                    <span className="text-muted-foreground">Closed</span>
                  ) : (
                    <span className="flex flex-wrap items-center gap-2">
                      <Input
                        type="time"
                        className="h-8 w-28"
                        value={toTime(w[0])}
                        disabled={disabled || allDay}
                        aria-label={`${name}: ${DAYS[day]} opens`}
                        onChange={(e) => {
                          const m = fromTime(e.target.value);
                          if (m !== null && m < w[1]) setDay(day, [m, w[1]]);
                        }}
                      />
                      <span aria-hidden>to</span>
                      <Input
                        type="time"
                        className="h-8 w-28"
                        value={allDay ? '23:59' : toTime(w[1])}
                        disabled={disabled || allDay}
                        aria-label={`${name}: ${DAYS[day]} closes`}
                        onChange={(e) => {
                          const m = fromTime(e.target.value);
                          if (m !== null && m > w[0]) setDay(day, [w[0], m]);
                        }}
                      />
                      <label className="flex items-center gap-1 text-xs text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={allDay}
                          disabled={disabled}
                          aria-label={`${name}: ${DAYS[day]} all day`}
                          onChange={(e) => setDay(day, e.target.checked ? [0, 1440] : [480, 1020])}
                        />
                        All day
                      </label>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={value.skipHolidays}
          disabled={disabled}
          aria-label={`${name}: public holidays are closed`}
          onChange={(e) => onChange({ ...value, skipHolidays: e.target.checked })}
        />
        South African public holidays count as closed days
      </label>
    </div>
  );
}

const hoursText = (minutes: number) => String(Math.round((minutes / 60) * 100) / 100);

/** One number of hours, kept as minutes. Typing is allowed to be half done. */
function HoursInput({
  label,
  minutes,
  disabled,
  onChange,
}: {
  label: string;
  minutes: number;
  disabled?: boolean;
  onChange: (minutes: number) => void;
}) {
  return (
    <span className="grid gap-0.5">
      <Input
        type="number"
        min={0.25}
        step={0.25}
        className="h-8 w-24"
        aria-label={label}
        value={hoursText(minutes)}
        disabled={disabled}
        onChange={(e) => {
          const hours = Number(e.target.value);
          if (Number.isFinite(hours) && hours > 0) onChange(Math.max(1, Math.round(hours * 60)));
        }}
      />
      <span className="text-xs text-muted-foreground">{formatMinutes(minutes)}</span>
    </span>
  );
}

/**
 * The four priorities with a first-response target, a resolution target and which clock counts
 * them. With `inherit`, a row can follow the default (its box unticked) or be set for this
 * customer alone (ticked).
 */
export function TargetsEditor({
  targets,
  onChange,
  disabled,
  inherit,
  name,
}: {
  targets: SlaTarget[];
  onChange: (targets: SlaTarget[]) => void;
  disabled?: boolean;
  inherit?: {
    overridden: Set<WorkItemPriority>;
    onToggle: (p: WorkItemPriority, on: boolean) => void;
  };
  name: string;
}) {
  const edit = (priority: WorkItemPriority, patch: Partial<SlaTarget>) =>
    onChange(
      targets.map((t) => {
        if (t.priority !== priority) return t;
        const next = { ...t, ...patch };
        // Resolving can't be quicker than the first response.
        if (next.resolutionMinutes < next.responseMinutes) {
          if ('responseMinutes' in patch) next.resolutionMinutes = next.responseMinutes;
          else next.responseMinutes = next.resolutionMinutes;
        }
        return next;
      }),
    );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th scope="col" className="py-1.5 pr-2 font-normal">
              Priority
            </th>
            {inherit && (
              <th scope="col" className="px-2 py-1.5 font-normal">
                Own targets
              </th>
            )}
            <th scope="col" className="px-2 py-1.5 font-normal">
              First response (hours)
            </th>
            <th scope="col" className="px-2 py-1.5 font-normal">
              Resolution (hours)
            </th>
            <th scope="col" className="px-2 py-1.5 font-normal">
              Applies to
            </th>
          </tr>
        </thead>
        <tbody>
          {SLA_PRIORITIES.map((priority) => {
            const t = targets.find((x) => x.priority === priority)!;
            const own = inherit ? inherit.overridden.has(priority) : true;
            const off = disabled || !own;
            const label = PRIORITY_LABELS[priority];
            return (
              <tr key={priority} className="border-b last:border-0">
                <th scope="row" className="py-1.5 pr-2 text-left font-medium">
                  {label}
                </th>
                {inherit && (
                  <td className="px-2 py-1.5">
                    <input
                      type="checkbox"
                      checked={own}
                      disabled={disabled}
                      aria-label={`${name}: set own ${label} targets`}
                      onChange={(e) => inherit.onToggle(priority, e.target.checked)}
                    />
                  </td>
                )}
                <td className="px-2 py-1.5">
                  <HoursInput
                    label={`${name}: ${label} first response in hours`}
                    minutes={t.responseMinutes}
                    disabled={off}
                    onChange={(m) => edit(priority, { responseMinutes: m })}
                  />
                </td>
                <td className="px-2 py-1.5">
                  <HoursInput
                    label={`${name}: ${label} resolution in hours`}
                    minutes={t.resolutionMinutes}
                    disabled={off}
                    onChange={(m) => edit(priority, { resolutionMinutes: m })}
                  />
                </td>
                <td className="px-2 py-1.5">
                  <Select
                    className="h-8"
                    aria-label={`${name}: ${label} clock`}
                    value={t.clock}
                    disabled={off}
                    onChange={(e) =>
                      edit(priority, { clock: e.target.value as SlaTarget['clock'] })
                    }
                  >
                    <option value="hours">Business hours</option>
                    <option value="always">24/7</option>
                  </Select>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
