import type { ReplyFontView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from '@/lib/api';

/**
 * The font chosen for public replies (Admin, Mail). It is used only in the public-reply box and
 * the mail settings preview, never for the rest of the screen or for internal notes.
 */
export const REPLY_FONT_KEY = ['reply-font'];

/** Makes the browser load an uploaded font under its own family name, once. */
export function useLoadFont(font: ReplyFontView['font'] | undefined): void {
  const id = font?.id;
  const name = font?.name;
  useEffect(() => {
    if (!id || !name) return;
    const tag = document.createElement('style');
    tag.dataset.replyFont = id;
    // The name is checked on the server (letters, numbers, spaces, dots, dashes), so it
    // can't close the quotes.
    tag.textContent = `@font-face{font-family:'${name.replace(/[^A-Za-z0-9 ._-]/g, '')}';src:url('/api/mail/fonts/${id}/file');font-display:swap;}`;
    document.head.appendChild(tag);
    return () => tag.remove();
  }, [id, name]);
}

/** The reply font's CSS family (or undefined for the normal font), with its file loaded. */
export function useReplyFont(): { family: string | undefined; emailOn: boolean | undefined } {
  const query = useQuery({
    queryKey: REPLY_FONT_KEY,
    queryFn: () => api<ReplyFontView>('/mail/reply-font'),
    staleTime: 30_000,
  });
  useLoadFont(query.data?.font);
  return { family: query.data?.stack ?? undefined, emailOn: query.data?.emailOn };
}

/** Loads a font for a preview, given its stored details. */
export function fontStackFor(name: string, style: 'sans' | 'serif' | 'mono'): string {
  const family = name.replace(/[^A-Za-z0-9 ._-]/g, '');
  const [system, generic] =
    style === 'mono'
      ? ["'Courier New'", 'monospace']
      : style === 'serif'
        ? ["'Times New Roman'", 'serif']
        : ['Arial', 'sans-serif'];
  return `'${family}', ${system}, ${generic}`;
}
