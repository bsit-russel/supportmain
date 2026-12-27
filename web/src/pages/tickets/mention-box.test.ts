import { describe, expect, it } from 'vitest';
import { mentionBeingTyped, stillMentioned } from './mention-box';

describe('@mentions in notes', () => {
  it('finds the name being typed after an @', () => {
    expect(mentionBeingTyped('Hi @Tha', 7)).toEqual({ start: 3, query: 'Tha' });
    expect(mentionBeingTyped('@Thabo Nk', 9)).toEqual({ start: 0, query: 'Thabo Nk' });
    expect(mentionBeingTyped('Hi @', 4)).toEqual({ start: 3, query: '' });
  });

  it('ignores an @ inside a word, such as an email address, and finished names', () => {
    expect(mentionBeingTyped('mail me@example', 15)).toBeNull();
    expect(mentionBeingTyped('Hi @Thabo Nkosi and more', 24)).toBeNull();
    expect(mentionBeingTyped('no mention here', 15)).toBeNull();
  });

  it('keeps only people whose @name is still in the note', () => {
    const people = [
      { id: '1', displayName: 'Thabo Nkosi' },
      { id: '2', displayName: 'Johan Botha' },
    ];
    expect(stillMentioned('Over to @Thabo Nkosi please', people).map((p) => p.id)).toEqual(['1']);
  });
});
