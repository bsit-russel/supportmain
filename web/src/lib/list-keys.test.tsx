import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useListKeys } from './list-keys';

const NAMES = ['Jada', 'Jade', 'Jadon'];

function Box({ onPick }: { onPick: (name: string) => void }) {
  const [text, setText] = useState('jad');
  const keys = useListKeys(NAMES.length, true, text, (i) => onPick(NAMES[i]!));
  return (
    <div>
      <input
        aria-label="box"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          keys.onKeyDown(e);
        }}
      />
      <span data-testid="active">{keys.active}</span>
    </div>
  );
}

afterEach(cleanup);

describe('suggestion list keys', () => {
  it('moves with Down or Tab and fills with Enter', () => {
    const onPick = vi.fn();
    const { getByLabelText, getByTestId } = render(<Box onPick={onPick} />);
    const box = getByLabelText('box');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(getByTestId('active').textContent).toBe('0');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(getByTestId('active').textContent).toBe('1');
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    fireEvent.keyDown(box, { key: 'Tab' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith('Jade');
  });

  it('lets Tab move on from the last suggestion, and starts again when the text changes', () => {
    const { getByLabelText, getByTestId } = render(<Box onPick={vi.fn()} />);
    const box = getByLabelText('box');
    for (let i = 0; i < 3; i++) fireEvent.keyDown(box, { key: 'Tab' });
    expect(getByTestId('active').textContent).toBe('2');
    const notHandled = fireEvent.keyDown(box, { key: 'Tab' });
    expect(notHandled).toBe(true);
    act(() => {
      fireEvent.change(box, { target: { value: 'jade' } });
    });
    expect(getByTestId('active').textContent).toBe('-1');
  });
});

function Completing({ start, onPick }: { start: string; onPick: (name: string) => void }) {
  const names = ['Jamie Smith', 'Jason Botha', 'Thabo Nkosi'];
  const [text, setText] = useState(start);
  const matches = names.filter((n) => n.toLowerCase().includes(text.toLowerCase()));
  const keys = useListKeys(matches.length, true, text, (i) => onPick(matches[i]!), {
    labels: matches,
    text,
    setText,
  });
  return (
    <input
      aria-label="box"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        keys.onKeyDown(e);
      }}
    />
  );
}

describe('completing with Tab like a router terminal', () => {
  it('completes as far as the names agree, then fills the only match', () => {
    const onPick = vi.fn();
    const { getByLabelText } = render(<Completing start="j" onPick={onPick} />);
    const box = getByLabelText('box') as HTMLInputElement;
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box.value).toBe('Ja');
    expect(onPick).not.toHaveBeenCalled();
    // Nothing more can be completed, so Tab goes through the suggestions instead.
    fireEvent.change(box, { target: { value: 'Ja' } });
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box.value).toBe('Ja');
    fireEvent.change(box, { target: { value: 'Jam' } });
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(onPick).toHaveBeenCalledWith('Jamie Smith');
  });

  it('fills a single match even when the typed text is not its start', () => {
    const onPick = vi.fn();
    const { getByLabelText } = render(<Completing start="nkosi" onPick={onPick} />);
    fireEvent.keyDown(getByLabelText('box'), { key: 'Tab' });
    expect(onPick).toHaveBeenCalledWith('Thabo Nkosi');
  });
});
