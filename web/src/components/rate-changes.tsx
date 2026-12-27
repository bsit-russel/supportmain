import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

/** Dated changes to rates, newest first, with a way to take back a mistaken or planned one. */
export function RateChanges({
  changes,
  busy,
}: {
  changes: { key: string; from: string; text: string; onRemove?: () => void }[];
  busy: boolean;
}) {
  if (changes.length === 0) return null;
  return (
    <div className="grid gap-1 text-sm">
      <p className="font-medium">Dated changes</p>
      <ul className="divide-y rounded-md border" aria-label="Dated changes">
        {changes.map((c) => (
          <li key={c.key} className="flex items-center justify-between gap-2 px-2 py-1">
            <span>
              From {c.from}: <span className="text-muted-foreground">{c.text}</span>
            </span>
            {c.onRemove && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove the change from ${c.from}: ${c.text}`}
                disabled={busy}
                onClick={c.onRemove}
              >
                <Trash2 className="size-4" />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
