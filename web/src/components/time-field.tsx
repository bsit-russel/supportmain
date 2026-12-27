import { Input } from '@/components/ui/input';

/**
 * A time of day with the browser's own time picker (hour and minute lists that scroll round)
 * and a Now button beside it.
 * `onNow` should set exactly the current time; `onChange` gets the "HH:MM" text, or "".
 */
export function TimeField({
  id,
  label,
  value,
  onChange,
  onNow,
}: {
  id: string;
  /** The field's name, so the Now button reads "Set Start to now". */
  label: string;
  value: string;
  onChange: (text: string) => void;
  onNow: () => void;
}) {
  return (
    <div className="relative">
      <Input
        id={id}
        type="time"
        className="pr-11"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        aria-label={`Set ${label} to now`}
        className="absolute inset-y-0 right-1.5 my-auto h-6 rounded px-1 text-xs text-primary hover:underline"
        onClick={onNow}
      >
        Now
      </button>
    </div>
  );
}
