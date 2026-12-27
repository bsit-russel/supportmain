import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { monthRange } from '@/lib/date-range';

/** From and To dates with quick This month and Last month buttons. */
export function PeriodPicker({
  from,
  to,
  onChange,
}: {
  from: string;
  to: string;
  onChange: (range: { from: string; to: string }) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        type="date"
        aria-label="From"
        className="w-40"
        value={from}
        max={to}
        onChange={(e) => e.target.value && onChange({ from: e.target.value, to })}
      />
      <span aria-hidden>to</span>
      <Input
        type="date"
        aria-label="To"
        className="w-40"
        value={to}
        min={from}
        onChange={(e) => e.target.value && onChange({ from, to: e.target.value })}
      />
      <Button type="button" variant="outline" onClick={() => onChange(monthRange(0))}>
        This month
      </Button>
      <Button type="button" variant="outline" onClick={() => onChange(monthRange(-1))}>
        Last month
      </Button>
    </div>
  );
}
