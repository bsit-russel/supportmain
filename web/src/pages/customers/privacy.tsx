import type {
  ContactView,
  ErasurePreview,
  ErasureResult,
  PrivacyMention,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { ExportData } from '@/components/export-data';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { IdentityConfirm } from '../admin/identity-confirm';

/** Places that still name the person, in text someone else wrote. */
function Mentions({ mentions, more }: { mentions: PrivacyMention[]; more: boolean }) {
  if (!mentions.length) return null;
  return (
    <div className="grid gap-1 text-sm">
      <p>
        These still name them in text someone else wrote. Deleting does not change that text, so
        correct it yourself, preferably before you delete.
        {more && ' Only the first 200 places are listed.'}
      </p>
      <ul className="max-h-40 overflow-y-auto rounded-md border p-2" aria-label="Mentions">
        {mentions.map((m) => (
          <li key={`${m.reference}-${m.title}-${m.where}`}>
            {m.reference ? (
              <a className="underline" href={`/tickets/${m.reference}`} target="_blank">
                {m.reference}
              </a>
            ) : (
              m.title
            )}{' '}
            <span className="text-muted-foreground">({m.where})</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Export or delete one contact's personal data (super admins). */
export function ContactPrivacy({
  contact,
  onClose,
}: {
  contact: ContactView;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const name = contact.displayName ?? contact.email;
  const preview = useQuery({
    queryKey: ['privacy', 'contact', contact.id],
    queryFn: () => api<ErasurePreview>(`/privacy/contacts/${contact.id}/erasure`),
    gcTime: 0,
  });
  const erase = useMutation({
    mutationFn: (password: string) =>
      api<ErasureResult>(`/privacy/contacts/${contact.id}/erasure`, {
        method: 'POST',
        body: JSON.stringify({ password }),
      }),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ['customers'] });
    },
  });

  if (erase.data) {
    return (
      <Dialog title="Personal data deleted" onClose={onClose}>
        <div className="grid gap-2 text-sm">
          <p>Their details, messages and files have been deleted.</p>
          {erase.data.filesLeft > 0 && (
            <p className="text-destructive">
              {erase.data.filesLeft} stored file(s) could not be removed from the server’s disk. The
              server log says which.
            </p>
          )}
          <Mentions mentions={erase.data.mentions} more={erase.data.moreMentions} />
          <Button className="justify-self-start" onClick={onClose}>
            Done
          </Button>
        </div>
      </Dialog>
    );
  }
  if (confirming) {
    return (
      <IdentityConfirm
        title={`Delete ${name}’s personal data?`}
        confirmLabel="Delete personal data"
        pending={erase.isPending}
        error={erase.error}
        onConfirm={(password) => erase.mutate(password)}
        onClose={() => setConfirming(false)}
      >
        <p>This can’t be undone.</p>
      </IdentityConfirm>
    );
  }
  const p = preview.data;
  return (
    <Dialog title={`Personal data: ${name}`} onClose={onClose}>
      <div className="grid gap-4 text-sm">
        <section className="grid gap-1">
          <h3 className="font-medium">Export</h3>
          <p className="text-muted-foreground">
            Everything held about them, as a ZIP you can send to them.
          </p>
          <ExportData path={`contacts/${contact.id}`} />
        </section>
        <section className="grid gap-2 border-t pt-2.5">
          <h3 className="font-medium text-destructive">Delete personal data</h3>
          <FormError error={preview.error} />
          {p && (
            <>
              <p>
                Removes their name, email address and phone number, {p.messages} message(s) and{' '}
                {p.files} file(s) they sent. Their {p.tickets} ticket(s), your team’s replies, time
                and billing stay, under “Former contact”.
              </p>
              <ul className="list-disc pl-5 text-muted-foreground">
                <li>The original emails stay in your support mailbox. Delete them there.</li>
                <li>
                  Older backups still hold them until they age out. If you restore one, delete them
                  again.
                </li>
                {p.blocked && <li>Their address stays on your blocked senders list.</li>}
                {p.onlyContactFor.length > 0 && (
                  <li>
                    They are the only contact for: {p.onlyContactFor.join(', ')}. Add another
                    afterwards.
                  </li>
                )}
              </ul>
              <Mentions mentions={p.mentions} more={p.moreMentions} />
              <Button
                variant="outline"
                className="justify-self-start text-destructive"
                onClick={() => setConfirming(true)}
              >
                Delete personal data…
              </Button>
            </>
          )}
        </section>
      </div>
    </Dialog>
  );
}
