import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { CollapsibleSection } from './collapsible-section';

afterEach(cleanup);

describe('CollapsibleSection', () => {
  it('opens and closes from its heading and keeps the actions visible', async () => {
    render(
      <CollapsibleSection id="x" title="Contacts" actions={<button>New</button>}>
        <p>Inside</p>
      </CollapsibleSection>,
    );
    const heading = screen.getByRole('button', { name: 'Contacts' });
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Inside')).toBeNull();
    expect(screen.getByRole('button', { name: 'New' })).toBeTruthy();
    await userEvent.click(heading);
    expect(heading.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Inside')).toBeTruthy();
    await userEvent.click(heading);
    expect(screen.queryByText('Inside')).toBeNull();
  });

  it('can start open', () => {
    render(
      <CollapsibleSection id="y" title="Domains" defaultOpen>
        <p>Shown</p>
      </CollapsibleSection>,
    );
    expect(screen.getByText('Shown')).toBeTruthy();
  });
});
