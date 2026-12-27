import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useIdleTimeout } from '@/lib/idle';

/**
 * Signs the person out after their inactivity limit, with a warning a minute before that
 * they can dismiss to stay signed in.
 */
export function IdleWarning({ idleMinutes }: { idleMinutes: number }) {
  const queryClient = useQueryClient();
  const { warning, stay } = useIdleTimeout(idleMinutes, () => {
    // Asking again shows the sign-in page, which says why.
    void queryClient.invalidateQueries({ queryKey: ['me'] });
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (warning === null) return;
    const first = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [warning]);
  if (warning === null) return null;
  const seconds = Math.max(0, Math.ceil((warning.until - Math.max(now, warning.at)) / 1000));
  return (
    <Dialog title="Are you still there?" onClose={stay}>
      <p className="text-sm">
        You haven’t done anything for a while, so you’ll be signed out in{' '}
        <strong>
          {seconds} second{seconds === 1 ? '' : 's'}
        </strong>
        .
      </p>
      <div className="flex justify-end">
        <Button autoFocus onClick={stay}>
          Stay signed in
        </Button>
      </div>
    </Dialog>
  );
}
