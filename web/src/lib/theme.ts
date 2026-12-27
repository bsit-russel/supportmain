export type ThemeChoice = 'system' | 'light' | 'dark';

const KEY = 'supportmain-theme';
const media = () => window.matchMedia('(prefers-color-scheme: dark)');

export function getThemeChoice(): ThemeChoice {
  try {
    const value = localStorage.getItem(KEY);
    if (value === 'light' || value === 'dark') return value;
  } catch {
    // Storage blocked: follow the device.
  }
  return 'system';
}

/** Applies a theme choice to the page and remembers it on this device. */
export function setThemeChoice(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Storage blocked: the choice lasts until the page is reloaded.
  }
  applyTheme(choice);
}

export function applyTheme(choice: ThemeChoice = getThemeChoice()): void {
  const dark = choice === 'dark' || (choice === 'system' && media().matches);
  document.documentElement.classList.toggle('dark', dark);
}

/** Keeps "follow the device" up to date when the device switches between light and dark. */
export function watchSystemTheme(): () => void {
  const listener = () => {
    if (getThemeChoice() === 'system') applyTheme('system');
  };
  const query = media();
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}
