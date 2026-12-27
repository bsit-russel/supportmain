import { Plus } from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * The label of an "add" button: a + icon instead of the word,
 * followed by what is being added, if anything, as in "+ Domain". The word "Add" stays
 * in the button's name for screen readers.
 */
export function PlusLabel({ children }: { children?: ReactNode }) {
  return (
    <>
      <Plus className="size-4" aria-hidden />
      <span className="sr-only">Add</span>
      {children && (
        <>
          {' '}
          <span className="inline-block first-letter:uppercase">{children}</span>
        </>
      )}
    </>
  );
}
