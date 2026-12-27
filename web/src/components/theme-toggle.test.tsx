import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeToggle } from './theme-toggle';

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.classList.remove('dark');
});

describe('theme menu', () => {
  it('opens a menu instead of changing the theme, and applies the choice picked', async () => {
    render(<ThemeToggle />);
    await userEvent.click(screen.getByRole('button', { name: /Choose a theme/ }));
    // Opening the menu changes nothing by itself.
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(screen.getByRole('menuitemradio', { name: 'Follow my device' })).toHaveProperty(
      'ariaChecked',
      'true',
    );
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Dark' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes without changing anything on Escape', async () => {
    render(<ThemeToggle />);
    await userEvent.click(screen.getByRole('button', { name: /Choose a theme/ }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(localStorage.getItem('supportmain-theme')).toBeNull();
  });
});
