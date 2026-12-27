import { useMutation } from '@tanstack/react-query';
import { Code } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { api } from '@/lib/api';

const clean = (html: string) =>
  api<{ html: string }>('/mail/signature/clean', {
    method: 'POST',
    body: JSON.stringify({ html }),
  });

/**
 * The signature box: shows the signature as it will look, takes pasted formatting (from
 * Outlook, say) and has a Source button to import raw HTML. Everything pasted or imported is
 * cleaned by the server first, so what is shown is what is kept; {{agent}} becomes the
 * sending agent's name when a reply goes out.
 */
export function SignatureEditor({
  value,
  onChange,
  fontFamily,
  label = 'Signature',
  help,
}: {
  label?: string;
  help?: string;
  value: string | null;
  onChange: (html: string | null) => void;
  fontFamily?: string;
}) {
  const labelId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState<string | null>(null);
  const paste = useMutation({ mutationFn: clean });
  const importHtml = useMutation({
    mutationFn: clean,
    onSuccess: ({ html }) => {
      onChange(html.trim() || null);
      setSource(null);
    },
  });

  // Draw the saved value, but never while the person is typing in it (that would move the caret).
  useEffect(() => {
    const el = box.current;
    if (el && el.innerHTML.trim() !== (value ?? '')) el.innerHTML = value ?? '';
  }, [value]);

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <span id={labelId} className="text-sm">
          {label}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setSource(box.current?.innerHTML ?? value ?? '')}
        >
          <Code className="size-4" aria-hidden /> Source
        </Button>
      </div>
      <div
        ref={box}
        role="textbox"
        aria-multiline="true"
        aria-labelledby={labelId}
        contentEditable
        suppressContentEditableWarning
        style={fontFamily ? { fontFamily } : undefined}
        className="field-surface field-focus min-h-24 w-full rounded-md border [&_a]:text-blue-600 [&_a]:underline bg-background px-2 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
        onInput={(e) => onChange(e.currentTarget.innerHTML.trim() || null)}
        onPaste={(e) => {
          const html = e.clipboardData.getData('text/html');
          if (!html) return; // plain text pastes as it is
          e.preventDefault();
          // Remember where the caret was, so text typed meanwhile doesn't shift the paste.
          const selection = window.getSelection();
          const range =
            selection && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
          paste.mutate(html, {
            onSuccess: ({ html: cleaned }) => {
              box.current?.focus();
              if (range) {
                selection?.removeAllRanges();
                selection?.addRange(range);
              }
              document.execCommand('insertHTML', false, cleaned);
              onChange(box.current?.innerHTML.trim() || null);
            },
          });
        }}
      />
      <p className="text-xs text-muted-foreground">
        {help ??
          'Paste from Outlook to keep bold, colours, links, tables and pictures, or use Source to import HTML. Write {{agent}} where the sender’s name goes (Regards, {{agent}}). It is added to public replies only. Pictures must be small, and pictures copied from Outlook on a computer may not come across: use Source with a web address or a small embedded picture instead. Unsafe parts are removed when you paste or import.'}
      </p>
      <FormError error={paste.error} />
      {source !== null && (
        <Dialog title={`${label} source`} onClose={() => setSource(null)}>
          <form
            className="grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              importHtml.mutate(source);
            }}
          >
            <p className="text-sm text-muted-foreground">
              Paste the HTML here. When you save it, it is cleaned and shown formatted in the box.
            </p>
            <textarea
              aria-label={`${label} HTML`}
              rows={12}
              value={source}
              onChange={(e) => setSource(e.target.value)}
              spellCheck={false}
              className="w-full rounded-md border bg-background px-2 py-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
            />
            <FormError error={importHtml.error} />
            <div className="flex gap-2">
              <Button type="submit" variant="save" disabled={importHtml.isPending}>
                Save source
              </Button>
              <Button type="button" variant="outline" onClick={() => setSource(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
