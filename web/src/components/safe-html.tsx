import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

/** A colour written as #rgb, #rrggbb, rgb()/rgba() or black/white, as [r, g, b]; null otherwise. */
function parseColour(value: string): [number, number, number] | null {
  const v = value.trim().toLowerCase();
  if (v === 'black') return [0, 0, 0];
  if (v === 'white') return [255, 255, 255];
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return [...m[1]!].map((c) => parseInt(c + c, 16)) as [number, number, number];
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
  if (m)
    return [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16)) as [number, number, number];
  m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(v);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}
const brightness = ([r, g, b]: [number, number, number]) => (r * 299 + g * 587 + b * 114) / 1000;
const lighten = ([r, g, b]: [number, number, number], by: number) =>
  `rgb(${[r, g, b].map((c) => Math.round(c + (255 - c) * by)).join(',')})`;

/** What a text colour becomes in dark mode: null leaves it alone, '' drops it (page text colour). */
function darkText(colour: [number, number, number]): string | null {
  const b = brightness(colour);
  if (b < 60) return '';
  if (b < 140) return lighten(colour, 0.4);
  return null;
}

/** What a background becomes in dark mode: null leaves it alone. */
function darkBackground(colour: [number, number, number], page: string): string | null {
  const b = brightness(colour);
  if (b >= 250) return page;
  if (b > 200) {
    const grey = Math.round(335 - b);
    return `rgb(${grey},${grey},${grey})`;
  }
  return null;
}

/**
 * Dark mode, the way Outlook adapts an email: white panels let the page show through, other
 * light backgrounds become a mid grey, black text becomes the page's text colour and mid-dark
 * text such as teal is lightened. Light text and dark panels (a designed title bar) stay as they
 * were made. White becomes `page`, the colour the email sits on, as a solid colour rather than
 * transparent, so a dark frame around a white panel does not show through it.
 */
export function forDarkMode(html: string, page = 'transparent'): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  for (const el of Array.from(doc.body.querySelectorAll<HTMLElement>('*'))) {
    const colour = parseColour(el.style.color);
    const text = colour ? darkText(colour) : null;
    // A link whose dark colour is dropped follows its surroundings, like the text around it.
    if (text === '') {
      if (el.tagName === 'A') el.style.color = 'inherit';
      else el.style.removeProperty('color');
    } else if (text) el.style.color = text;
    for (const prop of ['background-color', 'background']) {
      const bg = parseColour(el.style.getPropertyValue(prop));
      const next = bg ? darkBackground(bg, page) : null;
      if (next) el.style.setProperty(prop, next);
    }
    const font = el.getAttribute('color');
    const fontColour = font ? parseColour(font) : null;
    const fontNext = fontColour ? darkText(fontColour) : null;
    if (fontNext === '') el.removeAttribute('color');
    else if (fontNext) el.setAttribute('color', fontNext);
    const bgcolor = el.getAttribute('bgcolor');
    const bgAttr = bgcolor ? parseColour(bgcolor) : null;
    const bgNext = bgAttr ? darkBackground(bgAttr, page) : null;
    if (bgNext) {
      // bgcolor only understands hex names, so an rgb() value there turns into a wrong colour.
      el.removeAttribute('bgcolor');
      el.style.setProperty('background-color', bgNext);
    }
  }
  return doc.body.innerHTML;
}

/** True when a computed colour has any transparency, e.g. rgba(..., 0.3) or oklch(... / 30%). */
export function translucent(colour: string): boolean {
  // Alpha is the fourth part of rgba(), or what follows a slash; rgb(0, 0, 0) has none.
  const m = /(?:^rgba\((?:[^,]+,){3}\s*|\/\s*)([\d.]+)(%?)\s*\)$/.exec(colour);
  if (!m) return false;
  const alpha = m[2] ? Number(m[1]) / 100 : Number(m[1]);
  return alpha < 0.99;
}

/** True when the (already cleaned) HTML has a picture that would be fetched from the web. */
export function hasRemoteImages(html: string): boolean {
  return /<img\b[^>]*\bsrc\s*=\s*["']?https?:/i.test(html);
}

/**
 * The app's look now: dark mode or not, and the colours set on <html>. It changes when either
 * does, so an open email is repainted.
 */
function useLook(): { dark: boolean; colours: string } {
  const read = () => ({
    dark: document.documentElement.classList.contains('dark'),
    colours: document.documentElement.getAttribute('style') ?? '',
  });
  const [look, setLook] = useState(read);
  useEffect(() => {
    const watcher = new MutationObserver(() => setLook(read()));
    watcher.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    return () => watcher.disconnect();
  }, []);
  return look;
}

/**
 * Shows HTML that the server has already cleaned (a customer's email, or the reply preview),
 * inside a sandboxed frame as a second line of defence: no scripts can run, the page's styles
 * and cookies are out of reach, and the frame may only load what its content security policy
 * allows. Pictures from the web are blocked unless `allowImages` is set (the reader asks for
 * them), since fetching one tells the sender the email was opened. Links open in a new tab.
 */
export function SafeHtml({
  html,
  allowImages = false,
  className,
  title,
}: {
  html: string;
  allowImages?: boolean;
  className?: string;
  title: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const { dark, colours } = useLook();
  // The page's own text colour, given to unstyled text in dark mode.
  const [fg, setFg] = useState(dark ? '#e5e5e5' : '#1a1a1a');
  // The colour behind the frame: the nearest ancestor with a background of its own.
  const [pageBg, setPageBg] = useState('transparent');
  useEffect(() => {
    if (!frame.current) return;
    setFg(getComputedStyle(frame.current).color);
    let node: HTMLElement | null = frame.current.parentElement;
    let found = 'transparent';
    while (node) {
      const c = getComputedStyle(node).backgroundColor;
      if (c && c !== 'transparent' && !translucent(c)) {
        found = c;
        break;
      }
      node = node.parentElement;
    }
    setPageBg(found);
  }, [dark, colours]);
  const [height, setHeight] = useState(60);
  const images = allowImages ? 'data: https: http:' : 'data:';
  const doc =
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${images}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<base target="_blank">` +
    `<meta name="color-scheme" content="${dark ? 'dark' : 'light'}">` +
    // The page shows through, and unstyled text takes the page's own text colour, so the email
    // sits in its message card like plain text does.
    `<style>html,body{margin:0;padding:0;background:transparent;color:${fg};` +
    `font:14px system-ui,-apple-system,Segoe UI,Arial,sans-serif;overflow-wrap:anywhere;overflow:hidden}` +
    // Pictures keep the sizes the sender gave them; only unsized ones scale to fit.
    `img{max-width:100%}img:not([height]):not([style*="height"]){height:auto}table{max-width:100%}` +
    // A picture in a table cell sits on the cell's top edge, so a bar made of one picture is as
    // tall as the picture and not taller (the gap under the text baseline is what made it thick).
    `td img{vertical-align:top}` +
    // Mail apps ignore the line height around a lone picture (the sender sets font-size 0 on it);
    // browsers don't, which makes bars thicker. A picture alone in its cell is a block.
    `td>img:only-child,td>span:only-child>img:only-child,td>a:only-child>img:only-child,` +
    `td>span:only-child>a:only-child>img:only-child{display:block}` +
    `a{color:${dark ? '#5eead4' : '#0b6e8a'}}blockquote{margin:0 0 0 .8em;padding-left:.8em;border-left:2px solid ${dark ? '#555' : '#ccc'}}</style>` +
    `</head><body>${dark ? forDarkMode(html, pageBg) : html}</body></html>`;

  const measure = () => {
    const root = frame.current?.contentDocument?.documentElement;
    if (root) setHeight(Math.min(Math.max(root.scrollHeight, 40), 20000));
  };
  useEffect(measure, [doc]);
  // Pictures arrive after the page loads and change its height, so keep measuring.
  const watcher = useRef<ResizeObserver | null>(null);
  const attach = () => {
    measure();
    watcher.current?.disconnect();
    const body = frame.current?.contentDocument?.body;
    if (body && typeof ResizeObserver !== 'undefined') {
      watcher.current = new ResizeObserver(measure);
      watcher.current.observe(body);
    }
  };
  useEffect(() => () => watcher.current?.disconnect(), []);

  return (
    <iframe
      ref={frame}
      title={title}
      // No allow-scripts: nothing in the email can run. allow-same-origin only lets this page
      // measure the frame's height; with scripts off it gives the email no power.
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      srcDoc={doc}
      onLoad={attach}
      scrolling="no"
      style={{ height, colorScheme: dark ? 'dark' : 'light' }}
      // No border of its own: the message's card around it is the one border.
      className={cn('block w-full border-0', className)}
    />
  );
}
