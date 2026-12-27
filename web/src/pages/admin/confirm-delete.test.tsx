import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDeleteButton } from './people';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ConfirmDeleteButton', () => {
  it('turns red and stays locked for five seconds before a second click deletes', () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    render(<ConfirmDeleteButton pending={false} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    const confirm = screen.getByRole('button', { name: 'Are you sure? (5)' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(confirm.className).toContain('bg-destructive');
    for (let i = 0; i < 4; i++) act(() => void vi.advanceTimersByTime(1000));
    expect(screen.getByRole('button', { name: 'Are you sure? (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Are you sure? (1)' }));
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete for good' }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('can be cancelled, and stands down if left alone', () => {
    vi.useFakeTimers();
    render(<ConfirmDeleteButton pending={false} onConfirm={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
    for (let i = 0; i < 5; i++) act(() => void vi.advanceTimersByTime(1000));
    act(() => void vi.advanceTimersByTime(15_000));
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeTruthy();
  });
});
