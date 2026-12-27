import { useEffect, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** How long the confirm button stays locked. */
export const CONFIRM_WAIT_SECONDS = 5;

/**
 * A confirmation window for risky changes: says what will happen, locks the confirm button for
 * five seconds, and can ask for the person's own password again (`askPassword`) so a stolen
 * session alone can't do it. `onConfirm` gets the typed password; `error` shows what went wrong.
 */
export function TimedConfirm({
  title,
  children,
  confirmLabel,
  askPassword = false,
  microsoft,
  pending,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  askPassword?: boolean;
  /**
   * For people with no local password: ask for a fresh Microsoft sign-in instead of a password.
   * `fresh` is true once they have just done it; the button is locked until then.
   */
  microsoft?: { fresh: boolean };
  pending: boolean;
  error: unknown;
  onConfirm: (password: string) => void;
  onClose: () => void;
}) {
  const [left, setLeft] = useState(CONFIRM_WAIT_SECONDS);
  const [password, setPassword] = useState('');
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(timer);
  }, [left]);
  const ready =
    left <= 0 && (microsoft ? microsoft.fresh : !askPassword || password.length > 0) && !pending;
  return (
    <Dialog title={title} onClose={onClose}>
      <form
        className="grid gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onConfirm(password);
        }}
      >
        <div className="grid gap-2 text-sm">{children}</div>
        {askPassword && microsoft && (
          <div className="grid gap-1.5 text-sm">
            {microsoft.fresh ? (
              <p role="status">Confirmed with Microsoft. You can go ahead.</p>
            ) : (
              <>
                <p>
                  You sign in with Microsoft, so confirm it is really you by signing in with
                  Microsoft again in the small window that opens. It closes by itself, and then you
                  press the button below.
                </p>
                <a
                  className="justify-self-start rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
                  href="/api/auth/microsoft/reauth"
                  target="_blank"
                  onClick={(e) => {
                    // A small window, so this page and what you were doing stay put.
                    const popup = window.open(
                      '/api/auth/microsoft/reauth',
                      'sm-reauth',
                      'popup,width=520,height=720',
                    );
                    if (popup) e.preventDefault();
                  }}
                >
                  Confirm with Microsoft
                </a>
              </>
            )}
          </div>
        )}
        {askPassword && !microsoft && (
          <div className="grid gap-1">
            <Label htmlFor="confirm-password">Type your own password to confirm</Label>
            <Input
              id="confirm-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        )}
        <FormError error={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={!ready}>
            {pending ? 'Working…' : left > 0 ? `${confirmLabel} (${left})` : confirmLabel}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
