import { Credit } from '@/components/credit';
import { Logo } from '@/components/logo';
import { Dialog } from '@/components/ui/dialog';

/** About SupportMain: the version, the credit and the licence. */
export function AboutDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="About SupportMain" onClose={onClose}>
      <div className="grid justify-items-center gap-2 text-center">
        <Logo className="size-12" title="" />
        <div>
          <p className="font-semibold">SupportMain</p>
          <p className="text-sm text-muted-foreground">Version {__APP_VERSION__}</p>
        </div>
        <Credit />
        <p className="text-xs text-muted-foreground">
          © 2026 Byte Size IT (Pty) Ltd. Free software under the MIT licence.
        </p>
      </div>
    </Dialog>
  );
}
