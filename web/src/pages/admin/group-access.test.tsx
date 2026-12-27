import type { GroupAccessRequest, GroupWork, VisibilitySettings } from '@supportmain/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessChanges, GroupAccess } from './group-access';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]', { headers: { 'content-type': 'application/json' } })),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const group = (id: string, name: string, more: Partial<GroupWork> = {}): GroupWork => ({
  id,
  name,
  kind: 'team',
  parentId: null,
  service: null,
  project: null,
  ...more,
});
const settings = {
  groups: [
    group('sup', 'Support', { kind: 'department', project: false }),
    group('net', 'Network', { parentId: 'sup' }),
    group('desk', 'Desk', { parentId: 'sup' }),
    group('proj', 'Projects', { kind: 'department' }),
  ],
  teamAccess: [
    { nodeId: 'sup', targetId: 'proj', open: false, edit: false },
    { nodeId: 'net', targetId: 'desk', open: true, edit: false },
  ],
} as unknown as VisibilitySettings;

/** The section with its draft, showing what Save would send. */
function show() {
  let draft: GroupAccessRequest = {};
  function Host() {
    const [value, setValue] = useState<GroupAccessRequest>({});
    draft = value;
    return (
      <GroupAccess
        nodeId="net"
        name="Network"
        settings={settings}
        draft={value}
        onDraft={setValue}
      />
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Host />
    </QueryClientProvider>,
  );
  return () => accessChanges(settings, 'net', draft);
}

describe('GroupAccess', () => {
  it('shows what a group follows, and can set it here and let go again', async () => {
    const changes = show();
    const service = screen.getByLabelText<HTMLSelectElement>('Service tickets');
    const project = screen.getByLabelText<HTMLSelectElement>('Project tickets');
    const shown = (el: HTMLSelectElement) => el.selectedOptions[0]!.textContent;
    expect(shown(service)).toBe('As the Visibility table says');
    expect(shown(project)).toBe('Same as Support (off)');
    expect(changes()).toBeNull();
    await userEvent.selectOptions(project, 'On');
    expect(changes()).toEqual({ project: true });
    await userEvent.selectOptions(project, 'Same as Support (off)');
    expect(changes()).toBeNull();
  });

  it('keeps Change inside Open, adds a group and removes one', async () => {
    const changes = show();
    expect(screen.getByText('From Support: see tickets of Projects.')).toBeTruthy();
    await userEvent.click(screen.getByLabelText('Desk: change'));
    expect(changes()).toEqual({ teamAccess: [{ targetId: 'desk', open: true, edit: true }] });
    await userEvent.click(screen.getByLabelText('Desk: open'));
    expect(changes()).toEqual({ teamAccess: [{ targetId: 'desk', open: false, edit: false }] });
    await userEvent.type(screen.getByRole('combobox', { name: 'Add a group' }), 'Proj');
    await userEvent.keyboard('{Enter}{Enter}');
    await userEvent.click(screen.getByLabelText('Remove access to Desk'));
    expect(changes()).toEqual({ teamAccess: [{ targetId: 'proj', open: true, edit: false }] });
  });
});
