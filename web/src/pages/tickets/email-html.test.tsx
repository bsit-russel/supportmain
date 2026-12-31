import type { MessageView, TicketView } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forDarkMode, translucent } from '@/components/safe-html';
import { Conversation } from './conversation';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticket = {
  id: 't1',
  reference: '261219-0001',
  subject: 'Printer',
  status: 'new',
  channel: 'email',
  kind: 'service',
  requester: {
    id: 'r1',
    email: 'pat@customer.test',
    displayName: 'Pat',
    company: null,
    vip: false,
  },
  cc: [],
} as unknown as TicketView;

const message = (bodyHtml: string | null, known = true): MessageView =>
  ({
    id: 'm1',
    kind: 'reply',
    author: { type: 'requester', id: 'r1', displayName: 'Pat', email: 'pat@customer.test', known },
    body: 'Hello plain',
    bodyHtml,
    isResolution: false,
    createdAt: new Date().toISOString(),
    attachments: [],
    mentions: [],
    mergedFrom: null,
  }) as MessageView;

function show(messages: MessageView[], unknownSender = false) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      let body: unknown = messages;
      if (url.includes('reply-font')) body = { stack: null, font: null, emailOn: true };
      if (url.includes('reply-signature')) body = { html: '<div><p>Anika M</p></div>' };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Conversation ticket={{ ...ticket, unknownSender }} />
    </QueryClientProvider>,
  );
}

describe('customer email in the conversation', () => {
  it('shows the formatted email in a sandboxed frame with no scripts, and can switch to plain text', async () => {
    show([message('<p><b>Hello</b> formatted</p>')]);
    const frame = (await screen.findByTitle('Email from Pat')) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(frame.getAttribute('srcdoc')).toContain('<b>Hello</b> formatted');
    // Web pictures are blocked by the frame's policy.
    expect(frame.getAttribute('srcdoc')).toContain('img-src data:');
    fireEvent.click(screen.getByText('Show as plain text'));
    expect(await screen.findByText('Hello plain')).toBeTruthy();
    fireEvent.click(screen.getByText('Show with formatting'));
    expect(await screen.findByTitle('Email from Pat')).toBeTruthy();
  });

  it('loads web pictures by default for a known customer', async () => {
    show([message('<p>Hi</p><img src="https://logo.example.com/p.gif">')]);
    const frame = (await screen.findByTitle('Email from Pat')) as HTMLIFrameElement;
    expect(frame.getAttribute('srcdoc')).toContain('img-src data: https: http:');
    expect(screen.queryByText(/Show pictures from the web/)).toBeNull();
  });

  it('asks before loading pictures from the web for a sender who is not a customer contact', async () => {
    // Even on a known customer's ticket: it is the writer that counts.
    show([message('<p>Hi</p><img src="https://tracker.example.com/p.gif">', false)]);
    const frame = (await screen.findByTitle('Email from Pat')) as HTMLIFrameElement;
    expect(frame.getAttribute('srcdoc')).not.toContain('https: http:');
    fireEvent.click(screen.getByText(/Show pictures from the web/));
    expect(
      ((await screen.findByTitle('Email from Pat')) as HTMLIFrameElement).getAttribute('srcdoc'),
    ).toContain('img-src data: https: http:');
  });

  it('shows old and typed messages as plain text', async () => {
    show([message(null)]);
    expect(await screen.findByText('Hello plain')).toBeTruthy();
    expect(screen.queryByTitle('Email from Pat')).toBeNull();
  });

  it('shows the signature read-only under the reply text, with a tooltip', async () => {
    show([]);
    const frame = (await screen.findByTitle('Signature')) as HTMLIFrameElement;
    expect(frame.getAttribute('srcdoc')).toContain('Anika M');
    expect(frame.closest('[title*="can\'t be edited"]')).toBeTruthy();
    expect(screen.queryByTitle('Email preview')).toBeNull();
  });

  it('knows a solid black from a see-through colour', () => {
    expect(translucent('rgb(0, 0, 0)')).toBe(false);
    expect(translucent('rgb(26, 26, 0)')).toBe(false);
    expect(translucent('rgba(0, 0, 0, 0)')).toBe(true);
    expect(translucent('oklch(1 0 0 / 30%)')).toBe(true);
  });

  it('adapts colours in dark mode the way Outlook does', async () => {
    const out = forDarkMode(
      '<table style="background-color:rgb(255,255,255)"><tr><td style="color:rgb(29,30,24)">a</td>' +
        '<td style="color:rgb(0,128,128)">b</td><td style="background-color:#f2f4f3">c</td>' +
        '<td style="background-color:#1a1a1a;color:#ffffff">d</td></tr></table>',
    );
    // White panel: the page shows through. Black text: the page's text colour.
    expect(out).toContain('background-color: transparent');
    expect(out).not.toContain('rgb(29, 30, 24)');
    // Teal is lightened; a light grey footer becomes a mid grey; dark panels and white text stay.
    expect(out).toContain('rgb(102, 179, 179)');
    expect(out).toContain('rgb(92, 92, 92)');
    expect(out).toContain('background-color:#1a1a1a;color:#ffffff');
  });

  it('paints white panels in the page colour so a dark frame behind them stays hidden', () => {
    const out = forDarkMode(
      '<table style="background-color:rgb(29,30,24)"><tr><td style="background-color:rgb(255,255,255)">a</td></tr></table>',
      'rgb(10, 10, 10)',
    );
    expect(out).toContain('background-color: rgb(10, 10, 10)');
  });

  it('maps the bgcolor attribute without leaving an invalid colour, and keeps link colours plain', () => {
    const out = forDarkMode(
      '<table bgcolor="#FFFFFF"><tr><td bgcolor="#F3F5F5"><a href="https://x.test" style="color:rgb(29,30,24)">l</a></td></tr></table>',
      'rgb(10, 10, 10)',
    );
    expect(out).not.toContain('bgcolor');
    expect(out).toContain('background-color: rgb(10, 10, 10)');
    expect(out).toMatch(/<a [^>]*color: inherit/);
  });

  it('is transparent, borderless and never scrolls on its own', async () => {
    show([message('<p>Hi</p>')]);
    const frame = (await screen.findByTitle('Email from Pat')) as HTMLIFrameElement;
    expect(frame.getAttribute('srcdoc')).toContain('background:transparent');
    expect(frame.className).toContain('border-0');
    expect(frame.getAttribute('scrolling')).toBe('no');
  });
});
