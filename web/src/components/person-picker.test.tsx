import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRESENCE_KEY } from '@/lib/presence';
import { PersonPicker } from './person-picker';

afterEach(cleanup);

const people = [
  { id: '1', displayName: 'Jamie Smith' },
  { id: '2', displayName: 'Jason Botha' },
];

function withClient(node: React.ReactNode, presence: Record<string, string> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(PRESENCE_KEY, presence);
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

describe('status dots', () => {
  it("shows a person's status beside their name, and nothing for people without one", () => {
    render(
      withClient(<PersonPicker label="Find" people={people} value={null} onPick={vi.fn()} />, {
        '1': 'away',
      }),
    );
    fireEvent.focus(screen.getByLabelText('Find'));
    const jamie = screen.getByRole('option', { name: /Jamie Smith/ });
    expect(jamie.querySelector('[data-status="away"]')).not.toBeNull();
    const jason = screen.getByRole('option', { name: /Jason Botha/ });
    expect(jason.querySelector('[data-status]')).toBeNull();
  });
});

describe('picking with a second step', () => {
  const setup = () => {
    const onPick = vi.fn();
    render(
      withClient(
        <PersonPicker label="Add a watcher" people={people} value={null} onPick={onPick} confirm />,
      ),
    );
    return { onPick, box: screen.getByLabelText('Add a watcher') as HTMLInputElement };
  };

  it('only fills the name when one is clicked, and adds on Enter', () => {
    const { onPick, box } = setup();
    fireEvent.focus(box);
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Jamie Smith' }));
    expect(onPick).not.toHaveBeenCalled();
    expect(box.value).toBe('Jamie Smith');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith(people[0]);
    expect(box.value).toBe('');
  });

  it('adds with the button, and typing again or Escape cancels', () => {
    const { onPick, box } = setup();
    fireEvent.focus(box);
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Jason Botha' }));
    fireEvent.change(box, { target: { value: 'Jas' } });
    expect(screen.queryByRole('button', { name: /^Add/ })).toBeNull();
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Jason Botha' }));
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: /^Add/ })).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.focus(box);
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Jason Botha' }));
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Add Jason Botha' }));
    expect(onPick).toHaveBeenCalledWith(people[1]);
  });
});
