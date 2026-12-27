import type { TicketView } from '@supportmain/shared';
import { describe, expect, it } from 'vitest';
import { mergeProblem } from './merge-dialog';

const t = (id: string, over: Partial<TicketView> = {}): TicketView =>
  ({
    id,
    reference: id,
    kind: 'service',
    status: 'open',
    mergedInto: null,
    company: { id: 'acme', name: 'Acme' },
    requester: { id: `r-${id}` },
    ...over,
  }) as unknown as TicketView;

describe('mergeProblem', () => {
  it('accepts open service tickets of one company', () => {
    expect(mergeProblem([t('a'), t('b')])).toBeNull();
  });
  it('needs at least two, and at most twenty', () => {
    expect(mergeProblem([t('a')])).toMatch(/two or more/);
    expect(mergeProblem(Array.from({ length: 21 }, (_, i) => t(`t${i}`)))).toMatch(/at most 20/);
  });
  it('refuses different customers', () => {
    expect(mergeProblem([t('a'), t('b', { company: { id: 'globex', name: 'Globex' } })])).toMatch(
      /same customer/,
    );
  });
  it('accepts a sender with no company only when it is the same sender', () => {
    const none = { company: null };
    expect(
      mergeProblem([
        t('a', { ...none, requester: { id: 'r1' } as never }),
        t('b', { ...none, requester: { id: 'r1' } as never }),
      ]),
    ).toBeNull();
    expect(mergeProblem([t('a', none), t('b', none)])).toMatch(/same customer/);
  });
  it('refuses project, cancelled and already merged tickets', () => {
    expect(mergeProblem([t('a'), t('b', { kind: 'project' })])).toMatch(/Project/);
    expect(mergeProblem([t('a'), t('b', { status: 'cancelled' })])).toMatch(/Cancelled/);
    expect(mergeProblem([t('a'), t('b', { mergedInto: { id: 'x', reference: 'x' } })])).toMatch(
      /already merged/,
    );
  });
});
