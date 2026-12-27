import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { usePendingLeave } from '@/lib/unsaved';

/** "Are you sure?" when someone leaves a page that still has unsaved changes. */
export function UnsavedDialog() {
  const [pending, clear] = usePendingLeave();
  if (!pending) return null;
  return (
    <Dialog title="Are you sure?" onClose={clear}>
      <p className="text-sm">You have unsaved changes. If you leave this page they are lost.</p>
      <div className="flex justify-end gap-2">
        <Button variant="save" onClick={clear} autoFocus>
          Stay on this page
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            const go = pending;
            clear();
            go();
          }}
        >
          Leave without saving
        </Button>
      </div>
    </Dialog>
  );
}
