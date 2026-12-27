import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';

/** Asks how long Away or Do not disturb should last (5 minutes up to 24 hours). */
export function CustomStatusDialog({
  title,
  onPick,
  onClose,
}: {
  title: string;
  onPick: (minutes: number) => void;
  onClose: () => void;
}) {
  const [hours, setHours] = useState('0');
  const [minutes, setMinutes] = useState('45');
  const total = (Number(hours) || 0) * 60 + (Number(minutes) || 0);
  const valid = total >= 5 && total <= 1440;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    onPick(total);
    onClose();
  }
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="grid gap-2.5" onSubmit={submit}>
        <div className="flex items-end gap-2.5">
          <label className="grid gap-1 text-sm font-medium">
            Hours
            <input
              type="number"
              min={0}
              max={24}
              className="w-20 rounded-md border px-2 py-1.5"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              autoFocus
            />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Minutes
            <input
              type="number"
              min={0}
              max={59}
              className="w-20 rounded-md border px-2 py-1.5"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
          </label>
        </div>
        <p className="text-sm text-muted-foreground">From 5 minutes up to 24 hours.</p>
        <div className="flex gap-2">
          <Button type="submit" variant="save" disabled={!valid}>
            Start
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
