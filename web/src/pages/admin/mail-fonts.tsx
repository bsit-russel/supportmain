import type { MailFontView, MailSettingsView, RecommendedFontView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2, Upload } from 'lucide-react';
import { useId, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { PlusLabel } from '@/components/plus-label';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { api } from '@/lib/api';
import { fontStackFor, REPLY_FONT_KEY, useLoadFont } from '@/lib/reply-font';

const KEY = ['mail-settings'];

/**
 * Reply fonts: fonts the organisation uploads (we supply only the recommended ones) and the one used for public
 * replies. Uploading and removing happen straight away; the choice is saved with the rest of
 * the mail settings.
 */
export function ReplyFonts({
  fonts,
  chosen,
  onChoose,
}: {
  fonts: MailFontView[];
  chosen: string | null;
  onChoose: (id: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const fileLabel = useId();
  // Changing the key empties the file box, so the same file can be chosen again.
  const [fileKey, setFileKey] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [style, setStyle] = useState<MailFontView['style']>('sans');
  const [note, setNote] = useState('');
  const [licensed, setLicensed] = useState(false);
  const recommended = useQuery({
    queryKey: ['mail-recommended-fonts'],
    queryFn: () => api<RecommendedFontView[]>('/mail/fonts/recommended'),
  });
  const addRecommended = useMutation({
    mutationFn: (slug: string) =>
      api<MailFontView>('/mail/fonts/recommended', {
        method: 'POST',
        body: JSON.stringify({ slug }),
      }),
    onSuccess: () => {
      refresh();
    },
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['mail-recommended-fonts'] });
    void queryClient.invalidateQueries({ queryKey: KEY });
    void queryClient.invalidateQueries({ queryKey: REPLY_FONT_KEY });
  };
  const upload = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.set('file', file!);
      form.set('name', name.trim());
      form.set('style', style);
      form.set('licenceConfirmed', String(licensed));
      form.set('licenceNote', note);
      return api<MailFontView>('/mail/fonts', { method: 'POST', body: form });
    },
    onSuccess: () => {
      setFile(null);
      setFileKey((k) => k + 1);
      setName('');
      setNote('');
      setLicensed(false);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/mail/fonts/${id}`, { method: 'DELETE' }),
    onSuccess: (_, id) => {
      if (id === chosen) onChoose(null);
      refresh();
    },
  });
  const current = fonts.find((f) => f.id === chosen);
  useLoadFont(current ? { id: current.id, name: current.name, format: current.format } : null);

  return (
    <div className="grid gap-2">
      <p className="text-sm text-muted-foreground">
        Public replies and the signature are written in this font, in the reply box and in the
        email. Internal notes and the rest of SupportMain keep their usual font. Besides the
        recommended free fonts below, SupportMain supplies no fonts: if you upload your own, make
        sure your licence allows it. Many fonts, such as Microsoft’s, are licensed for use on a
        computer but not for web embedding, so check this before uploading. Mail apps can only show
        fonts the reader already has, so a similar system font is named as the fall-back.
      </p>
      <div className="max-w-2xl rounded-md border p-2 text-sm">
        <p className="font-medium">Recommended free fonts</p>
        <p className="text-muted-foreground">
          These come with SupportMain and are free under open licences (the SIL Open Font License,
          and the Ubuntu Font Licence for Ubuntu Mono) that allow use on the web and in email.
          Adding one fills in its licence for you.
        </p>
        <ul className="mt-2 grid gap-1">
          {recommended.data?.map((f) => (
            <li key={f.slug} className="flex items-center justify-between gap-2">
              <span>
                <span className="font-medium">{f.name}</span>{' '}
                <span className="text-muted-foreground">
                  ({f.style === 'mono' ? 'monospace' : f.style === 'serif' ? 'serif' : 'sans-serif'}
                  )
                </span>
              </span>
              {f.added ? (
                <span className="text-muted-foreground">Added</span>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Add ${f.name}`}
                  disabled={addRecommended.isPending}
                  onClick={() => addRecommended.mutate(f.slug)}
                >
                  <PlusLabel>Add</PlusLabel>
                </Button>
              )}
            </li>
          ))}
        </ul>
        {recommended.isPending && <p className="mt-2 text-muted-foreground">Loading…</p>}
        <FormError error={recommended.error ?? addRecommended.error} />
      </div>
      <label className="grid max-w-md gap-1 text-sm">
        Font for public replies
        <Select value={chosen ?? ''} onChange={(e) => onChoose(e.target.value || null)}>
          <option value="">System font (default)</option>
          {fonts.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </Select>
      </label>
      {current && (
        <p
          className="max-w-md rounded-md border p-2 text-sm"
          style={{ fontFamily: fontStackFor(current.name, current.style) }}
        >
          The quick brown fox jumps over the lazy dog. 0123456789
        </p>
      )}
      {fonts.length > 0 && (
        <ul className="grid max-w-2xl gap-1 text-sm">
          {fonts.map((f) => (
            <li key={f.id} className="flex items-start justify-between gap-2 border-b py-1">
              <span>
                <span className="font-medium">{f.name}</span>{' '}
                <span className="text-muted-foreground">
                  · {f.format} · uploaded by {f.uploadedBy ?? 'unknown'} on{' '}
                  {new Date(f.uploadedAt).toLocaleDateString('en-ZA')}
                </span>
                {f.licenceNote && (
                  <span className="block whitespace-pre-wrap text-xs text-muted-foreground">
                    Licence: {f.licenceNote}
                  </span>
                )}
              </span>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove ${f.name}`}
                onClick={() => remove.mutate(f.id)}
              >
                <Trash2 className="size-4" aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="grid max-w-md gap-2 rounded-md border p-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (file && name.trim() && licensed) upload.mutate();
        }}
      >
        <h3 className="text-sm font-medium">Upload your own font</h3>
        <p className="text-xs text-muted-foreground">
          If you use another font, enter its licence type, text or web address below. What you enter
          is recorded for that font; nothing is filled in for you.
        </p>
        <div className="grid gap-1 text-sm">
          <span id={fileLabel}>Font file (.woff2, .woff, .ttf or .otf, up to 5 MB)</span>
          <div className="flex items-center gap-2">
            <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md bg-primary px-2.5 text-sm font-medium text-primary-foreground shadow-sm hover:opacity-90 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50">
              <Upload className="size-4" aria-hidden />
              Choose font file
              <input
                type="file"
                className="sr-only"
                key={fileKey}
                aria-labelledby={fileLabel}
                accept=".woff2,.woff,.ttf,.otf"
                onChange={(e) => {
                  const picked = e.target.files?.[0] ?? null;
                  setFile(picked);
                  if (picked && !name)
                    setName(picked.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '));
                }}
              />
            </label>
            <span className="text-muted-foreground">{file ? file.name : 'No file chosen'}</span>
          </div>
        </div>
        <label className="grid gap-1 text-sm">
          Font name
          <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          What it looks like (used when the reader’s mail app lacks it)
          <Select value={style} onChange={(e) => setStyle(e.target.value as MailFontView['style'])}>
            <option value="sans">Sans-serif (like Arial)</option>
            <option value="serif">Serif (like Times New Roman)</option>
            <option value="mono">Monospace (like Courier New)</option>
          </Select>
        </label>
        <label className="grid gap-1 text-sm">
          Licence type, text or web address (optional)
          <textarea
            rows={2}
            maxLength={2000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-md border bg-background px-2 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={licensed}
            onChange={(e) => setLicensed(e.target.checked)}
          />
          I hold a licence to use this font, including on the web and in email.
        </label>
        <FormError error={upload.error ?? remove.error} />
        <div>
          <Button
            type="submit"
            variant="outline"
            disabled={!file || !name.trim() || !licensed || upload.isPending}
          >
            <PlusLabel>Upload font</PlusLabel>
          </Button>
        </div>
      </form>
    </div>
  );
}

export type { MailSettingsView };
