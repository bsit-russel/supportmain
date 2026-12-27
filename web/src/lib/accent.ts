import {
  accentScale,
  BACKGROUND_SLOTS,
  backgroundProblem,
  DEFAULT_ACCENT,
  isHexColour,
  NO_BACKGROUNDS,
  slotMode,
  surfaceColours,
  type Backgrounds,
  type ThemeView,
} from '@supportmain/shared';

const KEY = 'supportmain-accent';
const BACKGROUNDS_KEY = 'supportmain-backgrounds';

const SURFACE_NAMES = ['background', 'card', 'muted', 'accent', 'secondary', 'border', 'input'];

/** Puts the chosen page and card colours on <html>; index.css falls back to the built-in ones. */
export function applyBackgrounds(chosen: Backgrounds): void {
  const root = document.documentElement;
  for (const mode of ['light', 'dark'] as const) {
    const colours = surfaceColours(mode, chosen);
    for (const name of SURFACE_NAMES) {
      const value = colours[name];
      if (value) root.style.setProperty(`--theme-${mode}-${name}`, value);
      else root.style.removeProperty(`--theme-${mode}-${name}`);
    }
  }
  try {
    if (BACKGROUND_SLOTS.some((slot) => chosen[slot])) {
      localStorage.setItem(BACKGROUNDS_KEY, JSON.stringify(chosen));
    } else {
      localStorage.removeItem(BACKGROUNDS_KEY);
    }
  } catch {
    // Storage blocked: the colours then show after the first answer from the server.
  }
}

export function applyTheme(theme: ThemeView): void {
  applyAccent(theme.accent);
  applyBackgrounds(theme.backgrounds ?? NO_BACKGROUNDS);
}

/**
 * Sets the app's accent colour (the install's choice, see Admin, Appearance): every "teal" in the
 * app is a shade of it. `null` goes back to the built-in teal. The last colour is remembered on
 * this device only so the page doesn't flash teal while the server's answer is on its way.
 */
export function applyAccent(accent: string | null): void {
  const root = document.documentElement;
  const valid = accent && isHexColour(accent) && accent.toLowerCase() !== DEFAULT_ACCENT;
  for (const shade of [
    '50',
    '100',
    '200',
    '300',
    '400',
    '500',
    '600',
    '700',
    '800',
    '900',
    '950',
  ]) {
    root.style.removeProperty(`--color-teal-${shade}`);
  }
  if (valid) {
    for (const [shade, value] of Object.entries(accentScale(accent))) {
      root.style.setProperty(`--color-teal-${shade}`, value);
    }
  }
  try {
    if (valid) localStorage.setItem(KEY, accent);
    else localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the colour then shows after the first answer from the server.
  }
}

/** Only colours that pass the same test as the server's, whatever the storage holds. */
function remembered(raw: string): Backgrounds {
  const saved = JSON.parse(raw) as Partial<Backgrounds>;
  const result = { ...NO_BACKGROUNDS };
  for (const slot of BACKGROUND_SLOTS) {
    const value = saved[slot];
    if (typeof value === 'string' && !backgroundProblem(slotMode(slot), value)) {
      result[slot] = value;
    }
  }
  return result;
}

/** Puts the remembered colours on the page straight away, before anything is drawn. */
export function applyRememberedTheme(): void {
  try {
    const accent = localStorage.getItem(KEY);
    if (accent) applyAccent(accent);
    const backgrounds = localStorage.getItem(BACKGROUNDS_KEY);
    if (backgrounds) applyBackgrounds(remembered(backgrounds));
  } catch {
    // Nothing remembered.
  }
}
