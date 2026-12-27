import { Dialog } from '@/components/ui/dialog';
import { SHORTCUT_HELP } from '@/lib/shortcuts';

/** The list of keyboard shortcuts, opened with "?". */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose}>
      <p className="text-sm text-muted-foreground">
        Shortcuts are off while you are typing in a box or a popup is open.
      </p>
      <table className="w-full text-sm">
        <tbody className="divide-y">
          {SHORTCUT_HELP.map((s) => (
            <tr key={s.keys}>
              <td className="py-1.5 pr-2 whitespace-nowrap">
                <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs">
                  {s.keys}
                </kbd>
              </td>
              <td className="py-1.5 pr-2">{s.does}</td>
              <td className="py-1.5 text-xs text-muted-foreground">{s.where}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}
