import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { FormError } from '@/components/auth-layout';
import { SaveBar } from '@/components/save-bar';

/**
 * One floating Save bar for a page with several sections that each have their own draft.
 * Each section reports its draft with `usePageSave`; the bar shows while any
 * section has changes and saves them all (only the changed ones), and Undo throws them all away.
 */
export type PageSaveEntry = {
  dirty: boolean;
  /** The draft is not valid, so Save is held back. */
  invalid?: boolean;
  save: () => Promise<unknown>;
  undo: () => void;
};

type Registry = {
  set: (key: string, entry: PageSaveEntry) => void;
  remove: (key: string) => void;
};

const PageSaveContext = createContext<Registry | null>(null);

export function PageSave({ children }: { children: ReactNode }) {
  // The latest functions of every section (read only in the handlers below), and, in state, which
  // sections have unsaved or invalid drafts (so the bar shows and hides).
  const entries = useRef(new Map<string, PageSaveEntry>());
  const [flags, setFlags] = useState<Record<string, { dirty: boolean; invalid: boolean }>>({});
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const [registry] = useState<Registry>(() => ({
    set: (key, entry) => {
      entries.current.set(key, entry);
      const next = { dirty: entry.dirty, invalid: !!entry.invalid };
      setFlags((old) =>
        old[key]?.dirty === next.dirty && old[key]?.invalid === next.invalid
          ? old
          : { ...old, [key]: next },
      );
    },
    remove: (key) => {
      entries.current.delete(key);
      setFlags((old) => {
        if (!(key in old)) return old;
        const { [key]: gone, ...rest } = old;
        void gone;
        return rest;
      });
    },
  }));

  const dirty = Object.values(flags).some((f) => f.dirty);
  const invalid = Object.values(flags).some((f) => f.dirty && f.invalid);

  const save = async () => {
    setPending(true);
    setSaved(false);
    setError(null);
    let failed = false;
    for (const entry of [...entries.current.values()].filter((e) => e.dirty)) {
      try {
        await entry.save();
      } catch (e) {
        failed = true;
        setError(e);
        break;
      }
    }
    setSaved(!failed);
    setPending(false);
  };

  return (
    <PageSaveContext.Provider value={registry}>
      {children}
      <FormError error={error} />
      <SaveBar
        dirty={dirty}
        pending={pending}
        saved={saved}
        disabled={invalid}
        note={invalid ? <span className="text-destructive">Check the values entered.</span> : null}
        onSave={() => void save()}
        onUndo={() => {
          setError(null);
          entries.current.forEach((e) => e.undo());
        }}
      />
    </PageSaveContext.Provider>
  );
}

/** Report a section's draft to the page's `PageSave` bar. Does nothing outside one. */
export function usePageSave(key: string, entry: PageSaveEntry) {
  const registry = useContext(PageSaveContext);
  useLayoutEffect(() => {
    registry?.set(key, entry);
  });
  useLayoutEffect(() => () => registry?.remove(key), [registry, key]);
}

/** True inside a `PageSave`, which then shows the one bar for the whole page. */
export function useInPageSave(): boolean {
  return useContext(PageSaveContext) !== null;
}
