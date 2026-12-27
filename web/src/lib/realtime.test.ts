import { describe, expect, it } from 'vitest';
import { presenceMessage } from './realtime';

const p = (name: string, replying = false) => ({ userId: name, name, replying });

describe('presence message', () => {
  it('says nothing when nobody else has the ticket open', () => {
    expect(presenceMessage([])).toBeNull();
  });
  it('names who is viewing', () => {
    expect(presenceMessage([p('Sam')])).toBe('Sam is also viewing this ticket.');
    expect(presenceMessage([p('Sam'), p('Lee')])).toBe('Sam and Lee are also viewing this ticket.');
    expect(presenceMessage([p('Sam'), p('Lee'), p('Kay')])).toBe(
      'Sam and 2 others are also viewing this ticket.',
    );
  });
  it('says who is replying, and who else is just looking', () => {
    expect(presenceMessage([p('Sam', true)])).toBe('Sam is replying to this ticket right now.');
    expect(presenceMessage([p('Sam', true), p('Lee')])).toBe(
      'Sam is replying to this ticket right now. Lee is also viewing it.',
    );
  });
});
