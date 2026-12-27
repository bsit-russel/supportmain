import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SaveBar } from './save-bar';

afterEach(cleanup);

describe('SaveBar', () => {
  it('is hidden until something changes, then offers Save and Undo', async () => {
    const onSave = vi.fn();
    const onUndo = vi.fn();
    const { rerender } = render(
      <SaveBar dirty={false} pending={false} saved={false} onSave={onSave} onUndo={onUndo} />,
    );
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    rerender(<SaveBar dirty pending={false} saved={false} onSave={onSave} onUndo={onUndo} />);
    expect(screen.getByText('Unsaved changes')).toBeTruthy(); // for screen readers
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onSave).toHaveBeenCalledOnce();
    expect(onUndo).toHaveBeenCalledOnce();
  });

  it('keeps Save switched off while the page is not valid, and says Saved afterwards', () => {
    const { rerender } = render(
      <SaveBar dirty pending={false} saved={false} disabled onSave={() => {}} />,
    );
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<SaveBar dirty={false} pending={false} saved onSave={() => {}} />);
    expect(screen.getByText('Saved')).toBeTruthy();
  });
});
