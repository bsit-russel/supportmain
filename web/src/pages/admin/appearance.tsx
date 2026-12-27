import {
  accentProblem,
  accentScale,
  accentWarning,
  ACCENT_PRESETS,
  BACKGROUND_PRESETS,
  BACKGROUND_SLOTS,
  backgroundProblem,
  DEFAULT_ACCENT,
  DEFAULT_BACKGROUNDS,
  DEFAULT_SCALE,
  NO_BACKGROUNDS,
  slotMode,
  type BackgroundSlot,
  type Backgrounds,
  type ThemeView,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { SaveBar } from '@/components/save-bar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { canAnywhere, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { ThemePreview } from './theme-preview';

/** Only the hex digits of whatever was typed or pasted: a leading # (or two) and spaces are ignored. */
export function hexDigits(value: string): string {
  return value
    .replace(/[^0-9a-fA-F]/g, '')
    .slice(0, 6)
    .toLowerCase();
}

/** A colour typed in short form (#abc) is written out when the box is left. */
function longForm(value: string): string {
  return /^#[0-9a-f]{3}$/.test(value)
    ? `#${[...value.slice(1)].map((c) => c + c).join('')}`
    : value;
}

const SLOT_LABELS: Record<BackgroundSlot, string> = {
  lightPage: 'Light page',
  lightCard: 'Light cards',
  darkPage: 'Dark page',
  darkCard: 'Dark cards',
};

/** A colour well and its hex code, for one colour. */
function ColourField({
  label,
  value,
  fallback,
  disabled,
  onChange,
}: {
  label: string;
  /** What is drafted or saved, possibly half typed. */
  value: string;
  /** What the colour well shows while the code is not a whole colour. */
  fallback: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="w-28">{label}</span>
      <input
        type="color"
        aria-label={`Pick ${label.toLowerCase()} colour`}
        disabled={disabled}
        value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-10 cursor-pointer rounded border bg-transparent p-0.5"
      />
      <span className="flex items-center gap-1">
        <span aria-hidden className="text-muted-foreground">
          #
        </span>
        <Input
          className="w-28"
          aria-label={`${label} colour code`}
          value={value.replace(/^#/, '')}
          maxLength={12}
          disabled={disabled}
          onChange={(e) => onChange(`#${hexDigits(e.target.value)}`)}
          onBlur={() => {
            if (longForm(value) !== value) onChange(longForm(value));
          }}
        />
      </span>
    </div>
  );
}

function PresetButton({
  name,
  swatches,
  pressed,
  disabled,
  onClick,
}: {
  name: string;
  swatches: string[];
  pressed: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={pressed}
      title={name}
      onClick={onClick}
      className={cn(
        'flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm hover:bg-accent disabled:opacity-60',
        pressed && 'border-foreground font-medium',
      )}
    >
      <span aria-hidden className="flex">
        {swatches.map((colour, i) => (
          <span
            key={i}
            className="size-4 rounded-full border not-first:-ml-1"
            style={{ backgroundColor: colour }}
          />
        ))}
      </span>
      {name}
    </button>
  );
}

/**
 * Admin, Appearance: the install's accent colour (Save
 * buttons, scrollbars and every other highlight) and the page and card colours for light and dark
 * mode. Presets or typed colours, samples of both modes that use only the draft, and one Save bar.
 * Colours that carry a meaning (SLA stages, project purple, site visits) never change.
 */
export function AppearanceTab() {
  const queryClient = useQueryClient();
  const access = useAccess();
  const editable = canAnywhere(access.data, 'organisation.configure');
  const theme = useQuery({ queryKey: ['theme'], queryFn: () => api<ThemeView>('/theme') });
  const current = theme.data?.accent ?? DEFAULT_ACCENT;
  const saved: Backgrounds = theme.data?.backgrounds ?? NO_BACKGROUNDS;
  const [draft, setDraft] = useState<string | null>(null);
  // Only the slots that were touched; null puts a slot back to the built-in colour.
  const [edits, setEdits] = useState<Partial<Backgrounds>>({});
  const shown = draft ?? current;
  const normal = shown.trim().toLowerCase();
  const problem = accentProblem(normal);
  const warning = problem ? null : accentWarning(normal);
  const chosen: Backgrounds = { ...saved, ...edits };

  const problems = BACKGROUND_SLOTS.flatMap((slot) => {
    const value = chosen[slot];
    const why = value === null ? null : backgroundProblem(slotMode(slot), value);
    return why ? [{ slot, why }] : [];
  });
  // The samples keep the saved colour for anything that can't be used.
  const usable: Backgrounds = { ...chosen };
  for (const { slot } of problems) usable[slot] = saved[slot];

  const accentDirty = draft !== null && normal !== current.toLowerCase();
  const changed = BACKGROUND_SLOTS.filter((slot) => chosen[slot] !== saved[slot]);

  const save = useMutation({
    mutationFn: (change: { accent?: string | null; backgrounds?: Partial<Backgrounds> }) =>
      api<ThemeView>('/theme', { method: 'PUT', body: JSON.stringify(change) }),
    onSuccess: (next, change) => {
      queryClient.setQueryData(['theme'], next);
      if (change.accent !== undefined) setDraft(null);
      if (change.backgrounds) setEdits({});
    },
  });

  // Nothing can be typed while a save is under way, so the answer can't drop it.
  const locked = !editable || save.isPending;

  const scale =
    (problem ? current : normal) === DEFAULT_ACCENT
      ? DEFAULT_SCALE
      : accentScale(problem ? current : normal);

  return (
    <section className="grid gap-2.5">
      <h2 className="text-sm font-semibold">Accent colour</h2>
      <p className="text-sm text-muted-foreground">
        The accent colour is used for Save buttons, scrollbars, the calendar's tickets, the project
        progress report and other highlights. Colours that carry a meaning (SLA yellow, amber and
        red, project purple, site visit orange) stay as they are.
      </p>

      <div role="group" aria-label="Preset colours" className="flex flex-wrap gap-2">
        {ACCENT_PRESETS.map((p) => (
          <PresetButton
            key={p.hex}
            name={p.name}
            swatches={[p.hex]}
            pressed={normal === p.hex}
            disabled={locked}
            onClick={() => setDraft(p.hex)}
          />
        ))}
      </div>

      <ColourField
        label="Accent"
        value={shown}
        fallback={current}
        disabled={locked}
        onChange={setDraft}
      />
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {warning && <p className="text-sm text-amber-700 dark:text-amber-400">{warning}</p>}

      <h2 className="mt-2 text-sm font-semibold">Backgrounds</h2>
      <p className="text-sm text-muted-foreground">
        The colour of the page and of the cards, menus and panels on it. Text boxes stay white in
        light mode and black in dark mode.
      </p>
      <div role="group" aria-label="Background presets" className="flex flex-wrap gap-2">
        {BACKGROUND_PRESETS.map((p) => (
          <PresetButton
            key={p.name}
            name={p.name}
            swatches={BACKGROUND_SLOTS.map((s) => p.colours[s] ?? DEFAULT_BACKGROUNDS[s])}
            pressed={BACKGROUND_SLOTS.every((s) => chosen[s] === p.colours[s])}
            disabled={locked}
            onClick={() => setEdits({ ...p.colours })}
          />
        ))}
      </div>
      <div className="grid gap-2">
        {BACKGROUND_SLOTS.map((slot) => (
          <ColourField
            key={slot}
            label={SLOT_LABELS[slot]}
            value={chosen[slot] ?? DEFAULT_BACKGROUNDS[slot]}
            fallback={saved[slot] ?? DEFAULT_BACKGROUNDS[slot]}
            disabled={locked}
            onChange={(value) => setEdits((e) => ({ ...e, [slot]: value }))}
          />
        ))}
      </div>
      {problems.map(({ slot, why }) => (
        <p key={slot} role="alert" className="text-sm text-destructive">
          {SLOT_LABELS[slot]}: {why}
        </p>
      ))}

      <h2 className="mt-2 text-sm font-semibold">Preview</h2>
      <p className="text-sm text-muted-foreground">
        Samples of both modes with the colours above. Nothing changes until you save.
      </p>
      <ThemePreview scale={scale} backgrounds={usable} />

      {!editable && (
        <p className="text-sm text-muted-foreground">Only super admins can change this.</p>
      )}
      <FormError error={save.error} />
      {editable && (
        <div>
          <Button
            variant="outline"
            type="button"
            disabled={save.isPending || theme.data?.accent === null || theme.data === undefined}
            onClick={() => save.mutate({ accent: null })}
          >
            Reset to default teal
          </Button>
        </div>
      )}
      {editable && (
        <SaveBar
          dirty={accentDirty || changed.length > 0}
          pending={save.isPending}
          saved={save.isSuccess}
          disabled={!!problem || problems.length > 0}
          note={
            problem || problems.length > 0 ? (
              <span className="text-sm text-destructive">Fix the colour marked in red.</span>
            ) : null
          }
          onSave={() =>
            save.mutate({
              ...(accentDirty ? { accent: normal === DEFAULT_ACCENT ? null : normal } : {}),
              ...(changed.length > 0
                ? { backgrounds: Object.fromEntries(changed.map((s) => [s, chosen[s]])) }
                : {}),
            })
          }
          onUndo={() => {
            setDraft(null);
            setEdits({});
          }}
        />
      )}
    </section>
  );
}
