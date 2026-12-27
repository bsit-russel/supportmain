import { ChevronDown, Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export interface DownloadItem {
  label: string;
  href: string;
}

/** One Download button that opens a small list of files to download. */
export function DownloadMenu({ items }: { items: readonly DownloadItem[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <div className="relative" ref={box}>
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-md border px-2 py-2 text-sm hover:bg-accent"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Download className="size-4" aria-hidden /> Download
        <ChevronDown className="size-4" aria-hidden />
      </button>
      {open && (
        <ul
          role="menu"
          aria-label="Download"
          className="field-surface absolute left-0 z-20 mt-1 min-w-48 rounded-md border bg-popover p-1 text-sm shadow-md"
        >
          {items.map((i) => (
            <li key={i.label} role="none">
              <a
                role="menuitem"
                href={i.href}
                className="block rounded px-2 py-2 outline-none hover:bg-accent focus:bg-accent focus-visible:outline-none"
                onClick={() => setOpen(false)}
              >
                {i.label}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
