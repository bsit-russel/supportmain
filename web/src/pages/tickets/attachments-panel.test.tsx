import type { AttachmentListItem, TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentFlag } from '@/components/attachment-flag';
import { ScrollableText } from './attachment-preview';
import { AttachmentsPanel } from './attachments-panel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const item = (over: Partial<AttachmentListItem>): AttachmentListItem => ({
  id: 'a1',
  fileName: 'router.log',
  contentType: 'text/plain',
  sizeBytes: 2048,
  receivedAt: '2026-12-01T10:00:00.000Z',
  messageId: 'm1',
  from: { type: 'requester', displayName: 'Naledi' },
  scanning: false,
  removed: false,
  preview: 'text',
  duplicateOf: null,
  copies: 1,
  newerVersion: false,
  earlierVersion: false,
  ...over,
});

describe('AttachmentFlag', () => {
  it('shows only when there are files, and says how many', () => {
    const { container } = render(<AttachmentFlag count={0} />);
    expect(container.textContent).toBe('');
    cleanup();
    render(<AttachmentFlag count={3} />);
    expect(screen.getByText('3 attachments')).toBeTruthy();
  });
});

describe('AttachmentsPanel', () => {
  beforeEach(() => {
    const files = [
      item({ copies: 2 }),
      item({ id: 'a2', fileName: 'copy.log', duplicateOf: 'a1' }),
      item({ id: 'a3', fileName: 'virus.exe', removed: true, preview: null }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(files), { status: 200 })),
    );
  });

  const renderPanel = (count: number) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AttachmentsPanel
          ticket={{ reference: '261221-0001', attachmentCount: count } as TicketView}
        />
      </QueryClientProvider>,
    );

  it('has no button on a ticket without files', () => {
    renderPanel(0);
    expect(screen.queryByText(/Attachments/)).toBeNull();
  });

  it('lists the files, hides repeats until asked, and flags removed ones', async () => {
    renderPanel(2);
    fireEvent.click(screen.getByText('Attachments (2)'));
    expect(await screen.findByText('Sent 2 times')).toBeTruthy();
    expect(screen.queryByText('copy.log')).toBeNull();
    expect(screen.getByText(/a virus was found/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Show repeats/));
    expect(screen.getByText('copy.log')).toBeTruthy();
    expect(screen.getByText('Repeat of router.log')).toBeTruthy();
    expect(screen.getByText('Download all as ZIP').closest('a')?.getAttribute('href')).toBe(
      '/api/tickets/261221-0001/attachments.zip',
    );
  });
});

describe('ScrollableText', () => {
  it('shows a line count and numbers every line', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    render(<ScrollableText text={'one\ntwo\nthree'} />);
    expect(screen.getByText('3 lines')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.getByText('three').className).toContain('whitespace-pre-wrap');
    cleanup();
    render(<ScrollableText text={'one\ntwo\nthree'} wrap={false} />);
    expect(screen.getByText('three').className).not.toContain('whitespace-pre-wrap');
  });
});
