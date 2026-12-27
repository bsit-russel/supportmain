import { describe, expect, it } from 'vitest';
import { markDuplicates, previewKind, previewType } from './attachments';
import { uniqueName } from './conversation.service';

const at = (n: number) => `2026-12-0${n}T10:00:00.000Z`;

describe('previewKind', () => {
  it('previews pictures, PDFs and plain text files only', () => {
    expect(previewKind('a.png', 'image/png')).toBe('image');
    expect(previewKind('a.bin', 'image/jpeg; name=x')).toBe('image');
    expect(previewKind('r.pdf', 'application/pdf')).toBe('pdf');
    expect(previewKind('router.log', 'application/octet-stream')).toBe('text');
    expect(previewKind('Switch.CONF', 'text/plain')).toBe('text');
    expect(previewKind('notes.txt', 'text/plain')).toBe('text');
  });
  it('never previews anything that could run in a browser', () => {
    expect(previewKind('x.html', 'text/html')).toBeNull();
    expect(previewKind('x.svg', 'image/svg+xml')).toBeNull();
    expect(previewKind('x.js', 'application/javascript')).toBeNull();
    expect(previewKind('x.docx', 'application/vnd.openxmlformats')).toBeNull();
    expect(previewKind('noextension', 'application/octet-stream')).toBeNull();
  });
  it('serves text as plain text whatever it was labelled', () => {
    expect(previewType('text', 'application/octet-stream')).toBe('text/plain; charset=utf-8');
    expect(previewType('pdf', 'application/pdf; x=y')).toBe('application/pdf');
  });
});

describe('markDuplicates', () => {
  it('marks identical content as a repeat of the first copy, whatever its name', () => {
    const m = markDuplicates([
      { id: 'a', fileName: 'quote.pdf', sha256: 's1', receivedAt: at(1) },
      { id: 'b', fileName: 'quote.pdf', sha256: 's1', receivedAt: at(2) },
      { id: 'c', fileName: 'renamed.pdf', sha256: 's1', receivedAt: at(3) },
    ]);
    expect(m.get('a')).toMatchObject({ duplicateOf: null, copies: 3 });
    expect(m.get('b')).toMatchObject({ duplicateOf: 'a', newerVersion: false });
    expect(m.get('c')).toMatchObject({ duplicateOf: 'a' });
  });
  it('treats the same name with different content as a newer version, never a duplicate', () => {
    const m = markDuplicates([
      { id: 'a', fileName: 'Config.txt', sha256: 's1', receivedAt: at(1) },
      { id: 'b', fileName: 'config.txt', sha256: 's2', receivedAt: at(2) },
      { id: 'c', fileName: 'config.txt', sha256: 's3', receivedAt: at(3) },
    ]);
    expect(m.get('a')).toMatchObject({
      duplicateOf: null,
      earlierVersion: true,
      newerVersion: false,
    });
    expect(m.get('b')).toMatchObject({
      duplicateOf: null,
      earlierVersion: true,
      newerVersion: true,
    });
    expect(m.get('c')).toMatchObject({
      duplicateOf: null,
      earlierVersion: false,
      newerVersion: true,
    });
  });
  it('leaves unrelated files alone', () => {
    const m = markDuplicates([
      { id: 'a', fileName: 'a.png', sha256: 's1', receivedAt: at(1) },
      { id: 'b', fileName: 'b.png', sha256: 's2', receivedAt: at(2) },
    ]);
    expect(m.get('a')).toEqual({
      duplicateOf: null,
      copies: 1,
      newerVersion: false,
      earlierVersion: false,
    });
    expect(m.get('b')).toEqual({
      duplicateOf: null,
      copies: 1,
      newerVersion: false,
      earlierVersion: false,
    });
  });
});

describe('uniqueName', () => {
  it('numbers repeated names in a ZIP, ignoring capitals', () => {
    const used = new Set<string>();
    expect(uniqueName('report.pdf', used)).toBe('report.pdf');
    expect(uniqueName('Report.PDF', used)).toBe('Report (2).PDF');
    expect(uniqueName('report.pdf', used)).toBe('report (3).pdf');
    expect(uniqueName('README', used)).toBe('README');
    expect(uniqueName('README', used)).toBe('README (2)');
  });
});
