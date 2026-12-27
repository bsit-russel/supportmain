import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusDot } from './status-dot';

afterEach(cleanup);

describe('StatusDot', () => {
  it('names each status for screen readers', () => {
    for (const [status, name] of [
      ['online', 'Online'],
      ['away', 'Away'],
      ['lunch', 'Lunch'],
      ['dnd', 'Do not disturb'],
      ['offline', 'Offline'],
    ] as const) {
      const { unmount } = render(<StatusDot status={status} />);
      expect(screen.getByRole('img', { name })).toBeTruthy();
      unmount();
    }
  });

  it('draws Do not disturb with a bar and Offline as an outline with a black centre', () => {
    const { container, rerender } = render(<StatusDot status="dnd" />);
    expect(container.querySelector('rect')).not.toBeNull();
    rerender(<StatusDot status="offline" />);
    const circle = container.querySelector('circle')!;
    expect(circle.getAttribute('fill')).toBe('#000');
    expect(circle.getAttribute('stroke')).not.toBeNull();
  });

  it('can be hidden from screen readers where the status is written out', () => {
    render(<StatusDot status="online" label={false} />);
    expect(screen.queryByRole('img')).toBeNull();
  });
});
