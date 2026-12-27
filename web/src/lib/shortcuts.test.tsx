import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useShortcut, useShortcutKeys } from './shortcuts';

function Harness({ onNew, onNext }: { onNew: () => void; onNext: () => void }) {
  useShortcutKeys(false);
  useShortcut('new-ticket', onNew);
  useShortcut('next', onNext);
  return (
    <div>
      <input aria-label="box" />
    </div>
  );
}

const press = (key: string, target: Element | Document = document) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '/');
});

describe('keyboard shortcuts', () => {
  it('runs the page’s action for a key', () => {
    const onNew = vi.fn();
    const onNext = vi.fn();
    render(<Harness onNew={onNew} onNext={onNext} />);
    press('c');
    press('j');
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('opens the help with F1 even while typing, and keeps the browser’s own help away', () => {
    const onHelp = vi.fn();
    function Help() {
      useShortcutKeys(false);
      useShortcut('help', onHelp);
      return <input aria-label="box" />;
    }
    const { getByLabelText } = render(<Help />);
    const event = new KeyboardEvent('keydown', { key: 'F1', bubbles: true, cancelable: true });
    act(() => {
      getByLabelText('box').dispatchEvent(event);
    });
    expect(onHelp).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('stays quiet while typing in a box', () => {
    const onNew = vi.fn();
    const { getByLabelText } = render(<Harness onNew={onNew} onNext={vi.fn()} />);
    press('c', getByLabelText('box'));
    expect(onNew).not.toHaveBeenCalled();
  });

  it('stays quiet while a popup is open, and with Ctrl held', () => {
    const onNew = vi.fn();
    render(<Harness onNew={onNew} onNext={vi.fn()} />);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }));
    });
    expect(onNew).not.toHaveBeenCalled();
    const popup = document.createElement('div');
    popup.setAttribute('role', 'dialog');
    document.body.append(popup);
    press('c');
    expect(onNew).not.toHaveBeenCalled();
  });

  it('goes to a page with g then a letter, and offers the pool only to people who assign', () => {
    render(<Harness onNew={vi.fn()} onNext={vi.fn()} />);
    press('g');
    press('t');
    expect(window.location.pathname).toBe('/tickets');
    press('g');
    press('u');
    expect(window.location.pathname).toBe('/tickets');
    press('g');
    press('k');
    expect(window.location.pathname).toBe('/tasks');
  });
});
