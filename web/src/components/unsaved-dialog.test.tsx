import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SaveBar } from '@/components/save-bar';
import { UnsavedDialog } from '@/components/unsaved-dialog';
import { navigate } from '@/lib/navigation';

afterEach(() => {
  cleanup();
  window.history.pushState({}, '', '/');
});

const page = (dirty: boolean) => (
  <>
    <UnsavedDialog />
    <SaveBar dirty={dirty} pending={false} saved={false} onSave={() => {}} onUndo={() => {}} />
  </>
);

describe('Unsaved changes warning', () => {
  it('moves on at once when nothing is waiting to be saved', () => {
    render(page(false));
    act(() => navigate('/somewhere'));
    expect(window.location.pathname).toBe('/somewhere');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks first, stays when told to, and leaves when told to', async () => {
    const user = userEvent.setup();
    render(page(true));
    act(() => navigate('/somewhere'));
    expect(await screen.findByRole('dialog', { name: 'Are you sure?' })).toBeTruthy();
    expect(window.location.pathname).toBe('/');
    await user.click(screen.getByRole('button', { name: 'Stay on this page' }));
    expect(window.location.pathname).toBe('/');
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => navigate('/somewhere'));
    await user.click(await screen.findByRole('button', { name: 'Leave without saving' }));
    expect(window.location.pathname).toBe('/somewhere');
  });

  it('also catches the browser Back button: the address stays and Leave goes back', async () => {
    const user = userEvent.setup();
    act(() => navigate('/page-one'));
    render(page(true));
    act(() => window.history.back());
    expect(await screen.findByRole('dialog', { name: 'Are you sure?' })).toBeTruthy();
    expect(window.location.pathname).toBe('/page-one');
    await user.click(screen.getByRole('button', { name: 'Leave without saving' }));
    expect(window.location.pathname).toBe('/');
  });
});
