import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimedConfirm } from './timed-confirm';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show(onConfirm = vi.fn(), askPassword = true) {
  render(
    <TimedConfirm
      title="Make a super admin?"
      confirmLabel="Make super admin"
      askPassword={askPassword}
      pending={false}
      error={null}
      onConfirm={onConfirm}
      onClose={vi.fn()}
    >
      <p>Thabo will be able to change every setting.</p>
    </TimedConfirm>,
  );
  return onConfirm;
}

describe('TimedConfirm', () => {
  it('stays locked for five seconds, and also needs the password when asked', () => {
    vi.useFakeTimers();
    const onConfirm = show();
    const button = () => screen.getByRole('button', { name: /^Make super admin/ });
    expect((button() as HTMLButtonElement).disabled).toBe(true);
    expect(button().textContent).toBe('Make super admin (5)');
    for (let i = 0; i < 5; i++) act(() => void vi.advanceTimersByTime(1000));
    expect(button().textContent).toBe('Make super admin');
    // The wait is over but there is no password yet.
    expect((button() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type your own password to confirm'), {
      target: { value: 'secret-password' },
    });
    expect((button() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button());
    expect(onConfirm).toHaveBeenCalledWith('secret-password');
  });

  it('does not ask for a password when not told to', () => {
    vi.useFakeTimers();
    const onConfirm = show(vi.fn(), false);
    expect(screen.queryByLabelText('Type your own password to confirm')).toBeNull();
    for (let i = 0; i < 5; i++) act(() => void vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole('button', { name: 'Make super admin' }));
    expect(onConfirm).toHaveBeenCalledWith('');
  });

  it('asks Microsoft-only people for a fresh Microsoft sign-in instead of a password', () => {
    vi.useFakeTimers();
    const render1 = (fresh: boolean) =>
      render(
        <TimedConfirm
          title="Confirm"
          confirmLabel="Go"
          askPassword
          microsoft={{ fresh }}
          pending={false}
          error={null}
          onConfirm={vi.fn()}
          onClose={vi.fn()}
        >
          <p>x</p>
        </TimedConfirm>,
      );
    render1(false);
    for (let i = 0; i < 5; i++) act(() => void vi.advanceTimersByTime(1000));
    expect(screen.queryByLabelText('Type your own password to confirm')).toBeNull();
    expect(screen.getByRole('link', { name: 'Confirm with Microsoft' }).getAttribute('href')).toBe(
      '/api/auth/microsoft/reauth',
    );
    expect((screen.getByRole('button', { name: 'Go' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    render1(true);
    for (let i = 0; i < 5; i++) act(() => void vi.advanceTimersByTime(1000));
    expect((screen.getByRole('button', { name: 'Go' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
