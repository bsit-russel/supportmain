/**
 * The page and card colours an admin can choose, for light and for dark mode.
 * Text colours never change, so a colour that would make text hard to read is
 * refused. Hover rows, muted panels and light-mode borders are worked out from the chosen colour.
 */
export const BACKGROUND_SLOTS = ['lightPage', 'lightCard', 'darkPage', 'darkCard'] as const;
export type BackgroundSlot = (typeof BACKGROUND_SLOTS)[number];
/** null means the built-in colour. */
export type Backgrounds = Record<BackgroundSlot, string | null>;
export type ColourMode = 'light' | 'dark';

export const NO_BACKGROUNDS: Backgrounds = {
  lightPage: null,
  lightCard: null,
  darkPage: null,
  darkCard: null,
};

/** The built-in colours, as hex (they match web/src/index.css). */
export const DEFAULT_BACKGROUNDS: Record<BackgroundSlot, string> = {
  lightPage: '#fafafa',
  lightCard: '#ffffff',
  darkPage: '#0a0a0a',
  darkCard: '#171717',
};

export const BACKGROUND_PRESETS: readonly { name: string; colours: Backgrounds }[] = [
  { name: 'Default', colours: NO_BACKGROUNDS },
  {
    name: 'Warm',
    colours: {
      lightPage: '#f7f2ea',
      lightCard: '#fffcf7',
      darkPage: '#13100c',
      darkCard: '#1f1a14',
    },
  },
  {
    name: 'Cool',
    colours: {
      lightPage: '#eff7f8',
      lightCard: '#fbfeff',
      darkPage: '#081113',
      darkCard: '#111d20',
    },
  },
  {
    name: 'Blue-grey',
    colours: {
      lightPage: '#e9edf4',
      lightCard: '#f8fafd',
      darkPage: '#0e131c',
      darkCard: '#19202d',
    },
  },
  {
    name: 'True black (dark mode)',
    colours: { lightPage: null, lightCard: null, darkPage: '#000000', darkCard: '#0d0d0d' },
  },
];

export const slotMode = (slot: BackgroundSlot): ColourMode =>
  slot.startsWith('light') ? 'light' : 'dark';

/** The grey "secondary" text in each mode: the faintest text that must stay readable. */
const MUTED_TEXT: Record<ColourMode, string> = { light: '#5d5d5d', dark: '#a1a1a1' };

function channels(hex: string): number[] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function mix(hex: string, toward: 0 | 255, pct: number): string {
  const rgb = channels(hex).map((v) => Math.round(v * (1 - pct / 100) + toward * (pct / 100)));
  return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Hover rows and muted panels: a step darker (light mode) or lighter (dark) than a surface. */
function raised(mode: ColourMode, surface: string): string {
  return mode === 'light' ? mix(surface, 0, 3.5) : mix(surface, 255, 7);
}

/** Why a colour can't be used as a background in this mode, or null when it is fine. */
export function backgroundProblem(mode: ColourMode, value: string): string | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(value)) return 'Use a colour like #f5f5f5 (six hex digits).';
  if (contrast(MUTED_TEXT[mode], raised(mode, value)) >= 4.5) return null;
  return mode === 'light'
    ? 'That colour is too dark for light mode: grey text would be hard to read. Pick a lighter one.'
    : 'That colour is too light for dark mode: grey text would be hard to read. Pick a darker one.';
}

/**
 * What one mode's surfaces become, keyed by the CSS variable's short name. Empty when neither
 * colour is chosen, so the built-in look stays exactly as it was.
 */
export function surfaceColours(mode: ColourMode, chosen: Backgrounds): Record<string, string> {
  const page = chosen[`${mode}Page`];
  const card = chosen[`${mode}Card`];
  if (!page && !card) return {};
  const shownPage = page ?? DEFAULT_BACKGROUNDS[`${mode}Page`];
  const shownCard = card ?? DEFAULT_BACKGROUNDS[`${mode}Card`];
  // Work from whichever surface is nearer the text, so a hover shows on both.
  const pageIsDarker = luminance(shownPage) < luminance(shownCard);
  const base = pageIsDarker === (mode === 'light') ? shownPage : shownCard;
  const hover = raised(mode, base);
  return {
    background: shownPage,
    card: shownCard,
    muted: hover,
    accent: hover,
    secondary: hover,
    // Dark mode's borders are see-through white, which already suits any dark colour.
    ...(mode === 'light' ? { border: mix(base, 0, 10), input: mix(base, 0, 10) } : {}),
  };
}
