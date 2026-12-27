import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddressChips } from './address-chips';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Harness({ start = [] as string[] }) {
  const [list, setList] = useState(start);
  return (
    <QueryClientProvider client={new QueryClient()}>
      <AddressChips
        label="Cc"
        value={list}
        onChange={setList}
        blocked={{ 'pat@customer.test': 'is the customer' }}
      />
      <output data-testid="out">{list.join('|')}</output>
    </QueryClientProvider>
  );
}

const type = (text: string) =>
  fireEvent.change(screen.getByLabelText('Cc'), { target: { value: text } });
const out = () => screen.getByTestId('out').textContent;

describe('AddressChips', () => {
  it('adds an address with Enter, lower-cased, and removes it again', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]')),
    );
    render(<Harness />);
    type('Lead@Acme.test');
    fireEvent.keyDown(screen.getByLabelText('Cc'), { key: 'Enter' });
    expect(out()).toBe('lead@acme.test');
    fireEvent.click(screen.getByRole('button', { name: 'Remove lead@acme.test from Cc' }));
    expect(out()).toBe('');
  });

  it('adds several pasted addresses and a comma confirms', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]')),
    );
    render(<Harness />);
    type('a@acme.test, b@acme.test');
    fireEvent.keyDown(screen.getByLabelText('Cc'), { key: 'Enter' });
    expect(out()).toBe('a@acme.test|b@acme.test');
    type('c@acme.test,');
    expect(out()).toBe('a@acme.test|b@acme.test|c@acme.test');
  });

  it('rejects bad, repeated and blocked addresses with a reason', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]')),
    );
    render(<Harness start={['a@acme.test']} />);
    for (const [text, reason] of [
      ['nonsense', /not a valid email address/],
      ['A@acme.test', /already in Cc/],
      ['pat@customer.test', /is the customer/],
    ] as const) {
      type(text);
      fireEvent.keyDown(screen.getByLabelText('Cc'), { key: 'Enter' });
      expect(screen.getByRole('alert').textContent).toMatch(reason);
    }
    expect(out()).toBe('a@acme.test');
  });

  it('keeps the good pasted addresses when a later one is bad', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]')),
    );
    render(<Harness />);
    type('a@acme.test, nonsense, b@acme.test');
    fireEvent.keyDown(screen.getByLabelText('Cc'), { key: 'Enter' });
    expect(out()).toBe('a@acme.test');
    expect(screen.getByRole('alert').textContent).toMatch(/nonsense is not a valid/);
    expect((screen.getByLabelText('Cc') as HTMLInputElement).value).toBe('nonsense, b@acme.test');
  });

  it('confirms a valid address that is still typed when the box loses focus', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]')),
    );
    render(<Harness />);
    type('late@acme.test');
    fireEvent.blur(screen.getByLabelText('Cc'));
    expect(out()).toBe('late@acme.test');
  });

  it('removes the last chip with Backspace in an empty box, like Gmail', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]')),
    );
    render(<Harness start={['a@acme.test', 'b@acme.test']} />);
    fireEvent.keyDown(screen.getByLabelText('Cc'), { key: 'Backspace' });
    expect(out()).toBe('a@acme.test');
  });
});
