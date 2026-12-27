import {
  DEFAULT_BACKGROUNDS,
  surfaceColours,
  type Backgrounds,
  type ColourMode,
} from '@supportmain/shared';
import type { CSSProperties } from 'react';

/** The built-in colours that don't come from the chosen ones, per mode (as in index.css). */
const FIXED: Record<ColourMode, Record<string, string>> = {
  light: {
    foreground: '#0a0a0a',
    'muted-foreground': '#5d5d5d',
    muted: '#f5f5f5',
    accent: '#f5f5f5',
    border: '#e5e5e5',
    field: '#ffffff',
  },
  dark: {
    foreground: '#fafafa',
    'muted-foreground': '#a1a1a1',
    muted: '#262626',
    accent: '#262626',
    border: 'rgb(255 255 255 / 10%)',
    field: '#000000',
  },
};

/** Every variable is set here, so a sample looks right whichever mode the app itself is in. */
function variables(
  mode: ColourMode,
  scale: Record<string, string>,
  backgrounds: Backgrounds,
): CSSProperties {
  const colours = {
    ...FIXED[mode],
    background: DEFAULT_BACKGROUNDS[`${mode}Page`],
    card: DEFAULT_BACKGROUNDS[`${mode}Card`],
    ...surfaceColours(mode, backgrounds),
  };
  return Object.fromEntries([
    ...Object.entries(colours).map(([name, value]) => [`--${name}`, value]),
    ...Object.entries(scale).map(([shade, value]) => [`--color-teal-${shade}`, value]),
  ]) as CSSProperties;
}

/** A small made-up screen: menu, list, card, field, buttons and a report bar. */
function Sample({ mode, style }: { mode: ColourMode; style: CSSProperties }) {
  const dark = mode === 'dark';
  const highlight = dark ? 'var(--color-teal-400)' : 'var(--color-teal-700)';
  return (
    <figure
      aria-label={dark ? 'Dark mode sample' : 'Light mode sample'}
      style={style}
      className="overflow-hidden rounded-md border bg-background text-sm text-foreground"
    >
      <figcaption className="border-b px-2.5 py-1.5 font-medium">
        {dark ? 'Dark mode' : 'Light mode'}
      </figcaption>
      <div className="grid grid-cols-[6.5rem_1fr]">
        <div className="grid content-start gap-1 border-r p-1.5">
          <span className="rounded bg-accent px-2 py-1 font-medium">Tickets</span>
          <span className="px-2 py-1 text-muted-foreground">Calendar</span>
          <span className="px-2 py-1 text-muted-foreground">Billing</span>
        </div>
        <div className="grid content-start gap-2 p-2.5">
          <div className="overflow-hidden rounded-md border bg-card">
            <div className="border-b px-2 py-1 text-muted-foreground">Open tickets</div>
            <div className="bg-accent px-2 py-1">Printer offline (hovered)</div>
            <div className="border-t px-2 py-1">
              New laptop <span style={{ color: highlight }}>View</span>
            </div>
          </div>
          <div className="grid gap-1.5 rounded-md border bg-card p-2">
            <span className="text-muted-foreground">Reply</span>
            <span className="rounded-md border bg-field px-2 py-1">A text box</span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md bg-teal-700 px-2.5 py-1 font-medium text-white">
                Save
              </span>
              <span className="rounded-md border bg-background px-2.5 py-1">Cancel</span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                Tag
              </span>
            </div>
            <div
              aria-label="Progress"
              role="img"
              className="h-2 overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full w-3/5 bg-teal-600" />
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}

/** Light and dark samples side by side. */
export function ThemePreview({
  scale,
  backgrounds,
}: {
  scale: Record<string, string>;
  backgrounds: Backgrounds;
}) {
  return (
    <div className="grid max-w-3xl gap-2.5 sm:grid-cols-2">
      {(['light', 'dark'] as const).map((mode) => (
        <Sample key={mode} mode={mode} style={variables(mode, scale, backgrounds)} />
      ))}
    </div>
  );
}
