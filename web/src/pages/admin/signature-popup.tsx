import type { SignatureView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { Select } from './shared';
import { SignatureEditor } from './mail-signature';

/** What a settings popup can change a signature for. */
export interface SignatureTarget {
  /** The API address after /signatures/, such as nodes/<id> or users/<id>. */
  path: string;
  label: string;
}

const SOURCE_TEXT = (view: SignatureView) => {
  const s = view.inherited.source;
  if (s.kind === 'group') return `inherited from ${s.name ?? 'the group above'}`;
  if (s.kind === 'organisation') return 'the organisation signature';
  return 'none yet, so replies end with the agent’s name only';
};

function SignatureSection({ target }: { target: SignatureTarget }) {
  const queryClient = useQueryClient();
  const key = ['signature', target.path];
  const loaded = useQuery({
    queryKey: key,
    queryFn: () => api<SignatureView>(`/signatures/${target.path}`),
  });
  const [draft, setDraft] = useState<{ value: string | null } | null>(null);
  const save = useMutation({
    mutationFn: (signature: string | null) =>
      api<SignatureView>(`/signatures/${target.path}`, {
        method: 'PUT',
        body: JSON.stringify({ signature }),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(key, saved);
      void queryClient.invalidateQueries({ queryKey: ['reply-signature'] });
      setDraft(null);
    },
  });
  if (loaded.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (loaded.isError) return <FormError error={loaded.error} />;
  const view = loaded.data;
  const value = draft ? draft.value : view.own;
  return (
    <div className="grid gap-2">
      <SignatureEditor
        label="Signature"
        value={value}
        onChange={(v) => setDraft({ value: v })}
        help="Leave this empty to inherit. Replies end with the nearest signature found: the person’s own, then their team’s, their department’s, then the organisation’s. Write {{agent}} where the sender’s name goes. Paste from Outlook or use Source."
      />
      {!value && (
        <p className="text-sm text-muted-foreground">
          Nothing set here: it uses {SOURCE_TEXT(view)}.
          {view.inherited.html && (
            <span
              className="mt-1 block rounded-md border p-2"
              dangerouslySetInnerHTML={{ __html: view.inherited.html }}
            />
          )}
        </p>
      )}
      <FormError error={save.error} />
      <div className="flex gap-2">
        <Button
          variant="save"
          disabled={!draft || save.isPending}
          onClick={() => draft && save.mutate(draft.value)}
        >
          Save
        </Button>
        {draft && (
          <Button variant="outline" onClick={() => setDraft(null)}>
            Undo
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The settings popup an organogram box opens with its pencil button.
 * Today it holds the signature; more group settings can be added as sections. A box with
 * several places to set (the group and the people heading it) offers a choice at the top.
 * The server checks every save: only managers and up may change a signature.
 */
export function SettingsPopup({
  title,
  targets,
  onClose,
}: {
  title: string;
  targets: SignatureTarget[];
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState(0);
  const target = targets[chosen] ?? targets[0]!;
  return (
    <Dialog title={`Signature: ${title}`} onClose={onClose} wide>
      <div className="grid w-full gap-2.5">
        {targets.length > 1 && (
          <label className="grid max-w-sm gap-1 text-sm">
            Set the signature for
            <Select value={String(chosen)} onChange={(e) => setChosen(Number(e.target.value))}>
              {targets.map((t, i) => (
                <option key={t.path} value={i}>
                  {t.label}
                </option>
              ))}
            </Select>
          </label>
        )}
        <h3 className="font-medium">Email signature</h3>
        <SignatureSection key={target.path} target={target} />
      </div>
    </Dialog>
  );
}
