/** Pure helpers for the ticket's Attachments panel: what can be previewed, and duplicate marking. */
import type { AttachmentPreview } from '@supportmain/shared';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TEXT_EXTENSIONS = new Set(['txt', 'log', 'conf']);

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase();
}

/**
 * How a file may be shown inside the desk. Only pictures, PDFs and plain text (.txt, .log, .conf)
 * are ever served inline; everything else is download-only. Text goes by the file's ending
 * because mail programs often label logs and configs as generic binary.
 */
export function previewKind(fileName: string, contentType: string): AttachmentPreview | null {
  const type = contentType.toLowerCase().split(';')[0]!.trim();
  if (IMAGE_TYPES.has(type)) return 'image';
  if (type === 'application/pdf') return 'pdf';
  if (TEXT_EXTENSIONS.has(extensionOf(fileName))) return 'text';
  return null;
}

/** The type a previewed file is served as: its own for pictures and PDFs, plain text for text. */
export function previewType(kind: AttachmentPreview, contentType: string): string {
  if (kind === 'text') return 'text/plain; charset=utf-8';
  return contentType.toLowerCase().split(';')[0]!.trim();
}

export interface DuplicateInput {
  id: string;
  fileName: string;
  sha256: string;
  /** Oldest first is how the list is sorted before this is called. */
  receivedAt: string;
}

export interface DuplicateMark {
  /** The earliest file with exactly the same content, when this one is a repeat of it. */
  duplicateOf: string | null;
  /** How many times this content was sent in all (on its first copy; 1 otherwise). */
  copies: number;
  /** An earlier file had this name but different content: this is a newer version. */
  newerVersion: boolean;
  /** A later file has this name with different content: this one has been replaced. */
  earlierVersion: boolean;
}

/**
 * Marks repeats among a ticket's attachments, oldest first. Identical content (same SHA-256)
 * is an exact duplicate of the first copy, whatever it is called. The same name with different
 * content is a revision: later ones are newer versions and are always allowed. Nothing is ever
 * removed or blocked; the marks only help the person reading.
 */
export function markDuplicates(files: readonly DuplicateInput[]): Map<string, DuplicateMark> {
  const firstBySha = new Map<string, string>();
  const copies = new Map<string, number>();
  const lastByName = new Map<string, string>();
  const marks = new Map<string, DuplicateMark>();
  for (const f of files) {
    const first = firstBySha.get(f.sha256);
    const name = f.fileName.toLowerCase();
    if (first === undefined) {
      firstBySha.set(f.sha256, f.id);
      copies.set(f.id, 1);
    } else {
      copies.set(first, (copies.get(first) ?? 1) + 1);
    }
    const prior = lastByName.get(name);
    marks.set(f.id, {
      duplicateOf: first ?? null,
      copies: 1,
      newerVersion: first === undefined && prior !== undefined,
      earlierVersion: false,
    });
    if (first === undefined) {
      if (prior !== undefined) marks.get(prior)!.earlierVersion = true;
      lastByName.set(name, f.id);
    }
  }
  for (const [id, n] of copies) marks.get(id)!.copies = n;
  return marks;
}
