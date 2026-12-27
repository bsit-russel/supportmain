import { Download } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';

/** The most of a text file that is shown; a longer one says so and offers the download. */
export const MAX_PREVIEW_CHARS = 2_000_000;

/** A picture, a PDF, or a text file (.txt, .log, .conf) shown over the page. */
export function AttachmentPreviewDialog({
  file,
  src,
  downloadHref,
  onClose,
}: {
  file: { fileName: string; preview?: 'image' | 'pdf' | 'text' | null };
  src: string;
  downloadHref: string;
  onClose: () => void;
}) {
  // Long lines wrap to the window unless the person turns it off (then only the text scrolls
  // sideways; the line numbers and the scroll map stay put).
  const [wrap, setWrap] = useState(true);
  return (
    <Dialog title={file.fileName} onClose={onClose} huge>
      {file.preview === 'image' && (
        <img
          src={src}
          alt={file.fileName}
          className="mx-auto max-h-[75svh] max-w-full rounded border object-contain"
        />
      )}
      {file.preview === 'pdf' && (
        <iframe
          src={src}
          title={file.fileName}
          className="h-[75svh] w-full rounded border bg-white"
        />
      )}
      {file.preview === 'text' && <TextPreview src={src} wrap={wrap} />}
      <div className="flex items-center justify-between gap-2.5">
        {file.preview === 'text' ? (
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} />
            Wrap text
          </label>
        ) : (
          <span />
        )}
        <Button variant="outline" size="sm" asChild>
          <a href={downloadHref}>
            <Download aria-hidden />
            Download
          </a>
        </Button>
      </div>
    </Dialog>
  );
}

/** Reads at most `limit` characters of a response, so a huge log can't freeze the page. */
async function readText(res: Response, limit: number): Promise<{ text: string; cut: boolean }> {
  if (!res.body) {
    const text = await res.text();
    return { text: text.slice(0, limit), cut: text.length > limit };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > limit) {
      await reader.cancel();
      return { text: text.slice(0, limit), cut: true };
    }
  }
  text += decoder.decode();
  return { text, cut: false };
}

function TextPreview({ src, wrap }: { src: string; wrap: boolean }) {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'error' } | { status: 'ready'; text: string; cut: boolean }
  >({ status: 'loading' });
  useEffect(() => {
    const abort = new AbortController();
    fetch(src, { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error('failed');
        const { text, cut } = await readText(res, MAX_PREVIEW_CHARS);
        setState({ status: 'ready', text, cut });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ status: 'error' });
      });
    return () => abort.abort();
  }, [src]);
  if (state.status === 'loading') return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (state.status === 'error') {
    return (
      <p role="alert" className="text-sm text-destructive">
        Couldn’t load the file.
      </p>
    );
  }
  return (
    <>
      {state.cut && (
        <p role="status" className="text-xs text-muted-foreground">
          Only the first part of the file (about 2 million characters) is shown. Download the file
          for the rest.
        </p>
      )}
      <ScrollableText text={state.text} wrap={wrap} />
    </>
  );
}

const MAP_WIDTH = 72;

/**
 * Plain text in a scrollable box with an overview strip on its right, like an editor's
 * (KWrite's) scroll map: each line is a small bar as long as the line, the lighter box shows
 * where you are, and clicking or dragging the strip scrolls there.
 */
export function ScrollableText({ text, wrap = true }: { text: string; wrap?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<HTMLCanvasElement>(null);
  const [height, setHeight] = useState(0);
  const rows = useMemo(() => text.split('\n'), [text]);
  // Long lines wrap, so a line's share of the map follows how many rows it takes on screen.
  const lengths = useMemo(() => rows.map((l) => Math.min(l.trimEnd().length, 120)), [rows]);
  const digits = String(rows.length).length;
  const bars = useRef<{ key: string; canvas: HTMLCanvasElement } | null>(null);

  const draw = () => {
    const el = box.current;
    const canvas = map.current;
    if (!el || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const h = canvas.height;
    const ink = getComputedStyle(el).color;
    const key = `${h}|${ink}|${lengths.length}|${text.length}`;
    if (bars.current?.key !== key) {
      const layer = document.createElement('canvas');
      layer.width = MAP_WIDTH;
      layer.height = h;
      const g = layer.getContext('2d');
      if (g) {
        g.fillStyle = ink;
        g.globalAlpha = 0.35;
        const per = h / lengths.length;
        const bar = Math.max(1, Math.min(2, per));
        for (let i = 0; i < lengths.length; i += 1) {
          const len = lengths[i]!;
          if (len > 0) g.fillRect(2, i * per, Math.max(1, (len / 120) * (MAP_WIDTH - 4)), bar);
        }
      }
      bars.current = { key, canvas: layer };
    }
    ctx.clearRect(0, 0, MAP_WIDTH, h);
    ctx.drawImage(bars.current.canvas, 0, 0);
    // Where the box is looking now, in the app's teal (the same as the scrollbars and Save).
    const teal =
      getComputedStyle(document.documentElement).getPropertyValue('--scrollbar-thumb').trim() ||
      '#0f766e';
    ctx.fillStyle = teal;
    const top = (el.scrollTop / el.scrollHeight) * h;
    const view = Math.max(6, (el.clientHeight / el.scrollHeight) * h);
    ctx.globalAlpha = 0.28;
    ctx.fillRect(0, top, MAP_WIDTH, view);
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = teal;
    ctx.strokeRect(0.5, top + 0.5, MAP_WIDTH - 1, view - 1);
    ctx.globalAlpha = 1;
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setHeight(el.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(draw);

  const scrollTo = (clientY: number) => {
    const el = box.current;
    const canvas = map.current;
    if (!el || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    el.scrollTop = fraction * el.scrollHeight - el.clientHeight / 2;
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1">
      <p className="text-xs text-muted-foreground">
        {rows.length.toLocaleString('en-ZA')} {rows.length === 1 ? 'line' : 'lines'}
      </p>
      <div className="flex gap-1.5">
        <div
          ref={box}
          tabIndex={0}
          data-no-y-scrollbar
          role="region"
          aria-label="File contents"
          onScroll={draw}
          className="field-surface h-[68svh] min-w-0 flex-1 overflow-auto rounded border bg-background py-2.5 font-mono text-xs leading-snug"
        >
          {rows.map((line, i) => (
            <div key={i} className={wrap ? 'flex' : 'flex w-max min-w-full'}>
              <span
                aria-hidden
                className="sticky left-0 shrink-0 bg-background px-2.5 text-right text-muted-foreground select-none"
                style={{ minWidth: `${digits + 3}ch` }}
              >
                {i + 1}
              </span>
              <span
                className={
                  wrap
                    ? 'min-w-0 flex-1 pr-2.5 [overflow-wrap:anywhere] whitespace-pre-wrap'
                    : 'flex-1 pr-2.5 whitespace-pre'
                }
              >
                {line || ' '}
              </span>
            </div>
          ))}
        </div>
        <div className="shrink-0 self-stretch" style={{ width: MAP_WIDTH }}>
          <canvas
            ref={map}
            width={MAP_WIDTH}
            height={height || 1}
            aria-hidden
            title="Click or drag to move through the file"
            className="block h-full w-full cursor-pointer rounded border bg-background"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              scrollTo(e.clientY);
            }}
            onPointerMove={(e) => {
              if (e.buttons === 1) scrollTo(e.clientY);
            }}
          />
        </div>
      </div>
    </div>
  );
}
