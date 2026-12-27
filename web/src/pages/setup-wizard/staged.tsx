import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { FormError } from '@/components/auth-layout';
import { SaveBar } from '@/components/save-bar';
import { WIZARD_KEY } from './use-wizard';

/**
 * Apply and Save: on a page with a floating Save bar, a block's Apply
 * button only "locks in" what was typed (it is held here, nothing is sent), and the bar's Save
 * writes everything applied to the server. Undo, or leaving the page, drops it. Without a
 * `StagedChanges` page around them (the setup wizard) the blocks save straight away as before.
 */
type Staged = { order: number; signature: string; run: () => Promise<unknown> };

type StagedApi = {
  stage: (key: string, order: number, signature: string, run: () => Promise<unknown>) => void;
  unstage: (key: string) => void;
  /** Applied (held) with exactly these values. */
  isApplied: (key: string, signature: string) => boolean;
};

const StagedContext = createContext<StagedApi | null>(null);

/** Null outside a page with a Save bar: the block then saves at once. */
export function useStaged(): StagedApi | null {
  return useContext(StagedContext);
}

/**
 * Wraps a page whose blocks have an Apply button and shows its one Save bar. `extra` is a change
 * the page holds itself (the provider choice): it is saved first, when it is set.
 */
export function StagedChanges({
  children,
  extra,
}: {
  children: ReactNode;
  extra?: { dirty: boolean; save: () => Promise<unknown>; undo: () => void };
}) {
  const queryClient = useQueryClient();
  const held = useRef(new Map<string, Staged>());
  const [count, setCount] = useState(0);
  const [epoch, setEpoch] = useState(0);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const stage = useCallback<StagedApi['stage']>((key, order, signature, run) => {
    held.current.set(key, { order, signature, run });
    setCount(held.current.size);
    setSaved(false);
  }, []);
  const unstage = useCallback((key: string) => {
    held.current.delete(key);
    setCount(held.current.size);
  }, []);
  const isApplied = useCallback<StagedApi['isApplied']>(
    (key, signature) => held.current.get(key)?.signature === signature,
    // `count` changes whenever something is applied or dropped, so callers re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [count],
  );
  const api = useMemo(() => ({ stage, unstage, isApplied }), [stage, unstage, isApplied]);

  const save = async () => {
    setPending(true);
    setSaved(false);
    setError(null);
    let failed = false;
    try {
      if (extra?.dirty) {
        try {
          await extra.save();
        } catch (e) {
          failed = true;
          setError(e);
        }
      }
      // Each applied block goes in order; one that works is dropped from the list, one that fails
      // stays applied with its error so Save can be pressed again.
      const entries = [...held.current.entries()].sort((a, b) => a[1].order - b[1].order);
      for (const [key, item] of entries) {
        if (failed) break;
        try {
          await item.run();
          held.current.delete(key);
        } catch (e) {
          failed = true;
          setError(e);
        }
      }
      setCount(held.current.size);
      setSaved(!failed);
      await queryClient.invalidateQueries({ queryKey: WIZARD_KEY });
    } finally {
      setPending(false);
    }
  };
  const undo = () => {
    held.current.clear();
    setCount(0);
    setError(null);
    extra?.undo();
    // New key: every block starts again from what is saved.
    setEpoch((n) => n + 1);
  };

  return (
    <StagedContext.Provider value={api}>
      <div className="grid gap-4" key={epoch}>
        {children}
      </div>
      <FormError error={error} />
      <SaveBar
        dirty={count > 0 || !!extra?.dirty}
        pending={pending}
        saved={saved}
        onSave={() => void save()}
        onUndo={undo}
      />
    </StagedContext.Provider>
  );
}

/** The state of a block's Apply button. */
export function appliedLabel(applied: boolean): string {
  return applied ? 'Applied, not saved' : 'Apply';
}
