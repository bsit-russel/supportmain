import type { Backgrounds } from './backgrounds';

/**
 * The accent colour an admin can choose for their install. It is
 * the colour of Save buttons, scrollbars, calendar tickets and every other "teal" in the app: the
 * web app sets the teal scale from it (see `accentScale`). The default is the original teal-700.
 */
export const DEFAULT_ACCENT = '#0f766e';

export const ACCENT_PRESETS: readonly { name: string; hex: string }[] = [
  { name: 'Teal', hex: '#0f766e' },
  { name: 'Blue', hex: '#1d4ed8' },
  { name: 'Indigo', hex: '#4338ca' },
  { name: 'Purple', hex: '#7e22ce' },
  { name: 'Green', hex: '#15803d' },
  { name: 'Orange', hex: '#c2410c' },
  { name: 'Slate', hex: '#475569' },
];

/** White text must read on the accent (Save buttons): at least 4.5 to 1, the usual rule for text. */
export const MIN_ACCENT_CONTRAST = 4.5;

export function isHexColour(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

function channels(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The contrast of white text on this colour, 1 to 21. */
export function contrastWithWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

function mixWith(hex: string, toward: [number, number, number], pct: number): string {
  const rgb = channels(hex).map((v, i) =>
    Math.round(v * (1 - pct / 100) + toward[i]! * (pct / 100)),
  );
  return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** The dark-mode page is about this dark (oklch 0.145). */
const DARK_PAGE = '#0a0a0a';

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Why a colour can't be used, or null when it is fine. */
export function accentProblem(value: string): string | null {
  if (!isHexColour(value)) return 'Use a colour like #0f766e (six hex digits).';
  if (contrastWithWhite(value) < MIN_ACCENT_CONTRAST) {
    return 'That colour is too light: white text on Save buttons would be hard to read. Pick a darker one.';
  }
  // In dark mode the Save button sits on the dark page, and highlight text uses the 400 shade.
  if (
    contrast(value, DARK_PAGE) < 2 ||
    contrast(mixWith(value, [255, 255, 255], 42), DARK_PAGE) < 4.5
  ) {
    return 'That colour is too dark: it would hardly show in dark mode. Pick a lighter one.';
  }
  return null;
}

function hue(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function saturated(hex: string): boolean {
  const [r, g, b] = channels(hex);
  return Math.max(r, g, b) - Math.min(r, g, b) > 40;
}

/** Colours that carry a meaning in the app, so an accent near one of them can be confusing. */
const MEANING: readonly { name: string; hue: number }[] = [
  { name: 'red (SLA breached)', hue: 0 },
  { name: 'amber (SLA 90%)', hue: 35 },
  { name: 'yellow (SLA 80%)', hue: 50 },
  { name: 'purple (project tickets)', hue: 270 },
  { name: 'orange (site visits)', hue: 30 },
  { name: 'blue (tasks)', hue: 200 },
];

/** A gentle warning when the accent looks like a colour that means something, or null. */
export function accentWarning(value: string): string | null {
  if (!isHexColour(value) || !saturated(value)) return null;
  const h = hue(value);
  let best: { name: string; gap: number } | null = null;
  for (const m of MEANING) {
    const gap = Math.min(Math.abs(h - m.hue), 360 - Math.abs(h - m.hue));
    if (gap <= 18 && (!best || gap < best.gap)) best = { name: m.name, gap };
  }
  return best
    ? `This is close to ${best.name}, which keeps its own colour. It may be confusing.`
    : null;
}

/**
 * The shade scale (50 to 950) for an accent, as CSS values. The accent is the 700 shade; lighter
 * shades mix in white and darker ones black. The web app sets these as `--color-teal-*`, so every
 * teal in the app follows.
 */
export function accentScale(hex: string): Record<string, string> {
  const mix = (toward: 'white' | 'black', pct: number) =>
    `color-mix(in oklab, ${hex} ${100 - pct}%, ${toward})`;
  return {
    '50': mix('white', 94),
    '100': mix('white', 88),
    '200': mix('white', 76),
    '300': mix('white', 60),
    '400': mix('white', 42),
    '500': mix('white', 24),
    '600': mix('white', 12),
    '700': hex,
    '800': mix('black', 14),
    '900': mix('black', 30),
    '950': mix('black', 55),
  };
}

/** Tailwind's own teal, which the app shows when no accent is chosen. */
export const DEFAULT_SCALE: Record<string, string> = {
  '50': '#f0fdfa',
  '100': '#ccfbf1',
  '200': '#99f6e4',
  '300': '#5eead4',
  '400': '#2dd4bf',
  '500': '#14b8a6',
  '600': '#0d9488',
  '700': '#0f766e',
  '800': '#115e59',
  '900': '#134e4a',
  '950': '#042f2e',
};

/** What `GET /theme` returns. */
export interface ThemeView {
  /** The chosen accent, or null for the default teal. */
  accent: string | null;
  /** Chosen page and card colours; null in a slot means the built-in one. */
  backgrounds: Backgrounds;
}
