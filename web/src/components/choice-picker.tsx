import { PersonPicker, type PickerPerson } from '@/components/person-picker';

/** A type-to-filter list (Tab completes, Enter picks) with a Clear link, for one choice from a list of names. */
export function ChoicePicker({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: PickerPerson[];
  value: string;
  onChange: (id: string) => void;
}) {
  const chosen = items.find((i) => i.id === value) ?? null;
  return (
    <div className="grid gap-1 text-sm">
      <span>{label}</span>
      <div className="flex items-center gap-2">
        <PersonPicker
          label={label}
          placeholder="Type to search…"
          people={items}
          value={chosen}
          onPick={(p) => onChange(p.id)}
        />
        {value && (
          <button
            type="button"
            className="text-xs text-muted-foreground underline"
            onClick={() => onChange('')}
          >
            Clear
          </button>
        )}
      </div>
      {!chosen && <span className="text-muted-foreground">None</span>}
    </div>
  );
}
