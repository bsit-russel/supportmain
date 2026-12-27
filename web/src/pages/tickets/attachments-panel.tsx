import type { AttachmentListItem, TicketView } from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import {
  Copy,
  Download,
  Eye,
  File as FileIcon,
  FileText,
  Image as ImageIcon,
  MessageSquare,
  Paperclip,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { showMessage } from '@/lib/show-message';
import { AttachmentPreviewDialog } from './attachment-preview';

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const received = new Intl.DateTimeFormat('en-ZA', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function Icon({ item }: { item: AttachmentListItem }) {
  const cls = 'mt-0.5 size-4 shrink-0 text-muted-foreground';
  if (item.preview === 'image') return <ImageIcon className={cls} aria-hidden />;
  if (item.preview === 'pdf' || item.preview === 'text')
    return <FileText className={cls} aria-hidden />;
  return <FileIcon className={cls} aria-hidden />;
}

/**
 * The ticket's Attachments button and the panel it slides out on the right: every file on the
 * ticket in one place with who sent it and when, a link that jumps to the message it came with,
 * and marks for files that were sent more than once.
 */
export function AttachmentsPanel({ ticket }: { ticket: TicketView }) {
  const [open, setOpen] = useState(false);
  if (ticket.attachmentCount <= 0) return null;
  return (
    <>
      <Button variant="outline" className="justify-start" onClick={() => setOpen(true)}>
        <Paperclip aria-hidden />
        Attachments ({ticket.attachmentCount})
      </Button>
      {open && <Panel ticket={ticket} onClose={() => setOpen(false)} />}
    </>
  );
}

function Panel({ ticket, onClose }: { ticket: TicketView; onClose: () => void }) {
  const base = `/api/tickets/${ticket.reference}/attachments`;
  const files = useQuery({
    queryKey: ['tickets', ticket.reference, 'attachments'],
    queryFn: () => api<AttachmentListItem[]>(`/tickets/${ticket.reference}/attachments`),
  });
  const [showDuplicates, setShowDuplicates] = useState(false);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => panel.current?.focus(), []);
  const [previewing, setPreviewing] = useState<AttachmentListItem | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !previewing) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, previewing]);

  const all = files.data ?? [];
  const repeats = all.filter((f) => f.duplicateOf !== null);
  const shown = showDuplicates ? all : all.filter((f) => f.duplicateOf === null);
  const nameOf = new Map(all.map((f) => [f.id, f.fileName]));
  const downloadable = all.some((f) => !f.scanning && !f.removed && f.duplicateOf === null);

  return (
    <aside
      ref={panel}
      tabIndex={-1}
      aria-label="Attachments"
      className="outline-none fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col gap-2.5 border-l bg-card p-4 text-card-foreground shadow-lg"
    >
      <div className="flex items-start justify-between gap-2.5">
        <h2 className="text-lg font-semibold">Attachments</h2>
        <Button variant="ghost" size="icon" aria-label="Close attachments" onClick={onClose}>
          <X />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {downloadable && (
          <Button variant="outline" size="sm" asChild>
            <a href={`${base}.zip`}>
              <Download aria-hidden />
              Download all as ZIP
            </a>
          </Button>
        )}
        {repeats.length > 0 && (
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <input
              type="checkbox"
              checked={showDuplicates}
              onChange={(e) => setShowDuplicates(e.target.checked)}
            />
            Show repeats ({repeats.length})
          </label>
        )}
      </div>
      {files.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
      {files.isError && (
        <p role="alert" className="text-sm text-destructive">
          Couldn’t load the attachments.
        </p>
      )}
      <ul className="grid min-h-0 flex-1 content-start gap-2 overflow-y-auto">
        {shown.map((f) => (
          <li key={f.id} className="grid gap-1 rounded-md border p-2.5 text-sm">
            <div className="flex items-start gap-2">
              <Icon item={f} />
              <div className="min-w-0 flex-1">
                <p className="font-medium break-words">{f.fileName}</p>
                <p className="text-xs text-muted-foreground">
                  {fileSize(f.sizeBytes)} · {received.format(new Date(f.receivedAt))}
                </p>
                <p className="text-xs text-muted-foreground">
                  From {f.from.displayName ?? 'the customer'}
                  {f.from.type === 'agent' ? ' (agent)' : ''}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-1 text-xs">
              {f.copies > 1 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-amber-900 dark:bg-amber-950 dark:text-amber-100">
                  <Copy className="size-3" aria-hidden />
                  Sent {f.copies} times
                </span>
              )}
              {f.duplicateOf && (
                <span className="rounded-full bg-muted px-1.5 py-0.5">
                  Repeat of {nameOf.get(f.duplicateOf) ?? 'an earlier file'}
                </span>
              )}
              {f.newerVersion && (
                <span className="rounded-full bg-teal-100 px-1.5 py-0.5 text-teal-900 dark:bg-teal-950 dark:text-teal-100">
                  Newer version
                </span>
              )}
              {f.earlierVersion && (
                <span className="rounded-full bg-muted px-1.5 py-0.5">Earlier version</span>
              )}
            </div>
            {f.removed ? (
              <p className="text-xs text-destructive">Removed: a virus was found in this file.</p>
            ) : f.scanning ? (
              <p className="text-xs text-muted-foreground">
                Being scanned for viruses. It can be opened once it passes.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {f.preview && (
                  <Button variant="outline" size="sm" onClick={() => setPreviewing(f)}>
                    <Eye aria-hidden />
                    Preview
                  </Button>
                )}
                <Button variant="outline" size="sm" asChild>
                  <a href={`${base}/${f.id}`}>
                    <Download aria-hidden />
                    Download
                  </a>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  title="Go to the message this file arrived in"
                  onClick={() => {
                    onClose();
                    window.setTimeout(() => showMessage(f.messageId), 50);
                  }}
                >
                  <MessageSquare aria-hidden />
                  Go to message
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {previewing && (
        <AttachmentPreviewDialog
          file={previewing}
          src={`${base}/${previewing.id}/preview`}
          downloadHref={`${base}/${previewing.id}`}
          onClose={() => setPreviewing(null)}
        />
      )}
    </aside>
  );
}
