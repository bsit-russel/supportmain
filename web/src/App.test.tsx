import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

vi.mock('qrcode', () => ({ toDataURL: async () => 'data:image/png;base64,QR' }));

type Handler = (init?: RequestInit) => { status: number; body?: unknown };

function mockApi(overrides: Record<string, Handler>) {
  const routes: Record<string, Handler> = {
    'GET /api/setup': () => ({ status: 200, body: { needed: false } }),
    ...overrides,
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    // A route without a query string also answers that path with any query string.
    const handler = routes[key] ?? routes[key.split('?')[0]!];
    if (!handler) throw new Error(`Unexpected request: ${key}`);
    const { status, body } = handler(init);
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const user = { id: 'u1', email: 'ada@example.com', displayName: 'Ada Admin' };

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('login screen', () => {
  it('shows the email and password form when Microsoft sign-in is not set up', async () => {
    mockApi({
      'GET /api/auth/me': () => ({ status: 401, body: { message: 'You are not signed in.' } }),
      'GET /api/auth/options': () => ({ status: 200, body: { microsoft: false } }),
    });
    render(<App />);
    expect(await screen.findByLabelText('Email address')).toBeTruthy();
    expect(screen.queryByText('Sign in with Microsoft')).toBeNull();
    expect(screen.getByRole('link', { name: 'Byte Size IT' }).getAttribute('href')).toBe(
      'https://byte-size.co.za',
    );
  });

  it('offers Microsoft first, with "Try another way" for email and password', async () => {
    mockApi({
      'GET /api/auth/me': () => ({ status: 401, body: {} }),
      'GET /api/auth/options': () => ({ status: 200, body: { microsoft: true } }),
    });
    render(<App />);
    const microsoft = await screen.findByRole('link', { name: /Sign in with Microsoft/ });
    expect(microsoft.getAttribute('href')).toBe('/api/auth/microsoft');
    expect(screen.queryByLabelText('Email address')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try another way' }));
    expect(screen.getByLabelText('Email address')).toBeTruthy();
  });

  it('signs in, shows who is signed in, and signs out again', async () => {
    let signedIn = false;
    mockApi({
      'GET /api/auth/me': () =>
        signedIn ? { status: 200, body: { user, mfa: 'verified' } } : { status: 401, body: {} },
      'GET /api/auth/options': () => ({ status: 200, body: { microsoft: false } }),
      'POST /api/auth/login': (init) => {
        const body = JSON.parse(String(init?.body)) as { password: string };
        if (body.password !== 'right-password') {
          return { status: 401, body: { message: 'The email address or password is incorrect.' } };
        }
        return { status: 200, body: { user, mfa: 'code' } };
      },
      'POST /api/auth/mfa/verify': (init) => {
        const body = JSON.parse(String(init?.body)) as { code: string };
        if (body.code !== '123456')
          return { status: 400, body: { message: 'That code isn’t right.' } };
        signedIn = true;
        return { status: 200, body: { usedRecoveryCode: false, recoveryCodesLeft: 10 } };
      },
      'POST /api/auth/logout': () => {
        signedIn = false;
        return { status: 204 };
      },
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: false, nodes: {} } }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The email address or password is incorrect.',
    );

    await userEvent.clear(screen.getByLabelText('Password'));
    await userEvent.type(screen.getByLabelText('Password'), 'right-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    // A password is never enough: the authenticator code comes next.
    await userEvent.type(await screen.findByLabelText('6-digit code'), '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That code isn’t right.');
    await userEvent.clear(screen.getByLabelText('6-digit code'));
    await userEvent.type(screen.getByLabelText('6-digit code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(
      await screen.findByRole('heading', { name: /^Good (morning|afternoon|evening) Ada!$/ }),
    ).toBeTruthy();

    // Signing out is in the person's menu, so a stray click can't sign anyone out.
    await userEvent.click(screen.getByRole('button', { name: 'Your menu: Ada Admin' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByLabelText('Email address')).toBeTruthy();
  });

  it('asks for a reset link from "Forgot your password?"', async () => {
    const fetchMock = mockApi({
      'GET /api/auth/me': () => ({ status: 401, body: {} }),
      'GET /api/auth/options': () => ({ status: 200, body: { microsoft: false } }),
      'POST /api/auth/password-reset': () => ({
        status: 202,
        body: { message: 'If there is an account for that address, we have emailed a link.' },
      }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'ada@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Forgot your password?' }));
    expect((screen.getByLabelText('Email address') as HTMLInputElement).value).toBe(
      'ada@example.com',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Email me a reset link' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/emailed a link/);
    const sent = fetchMock.mock.calls.find((c) => c[0] === '/api/auth/password-reset');
    expect(JSON.parse(String(sent![1]!.body))).toEqual({ email: 'ada@example.com' });
  });

  it('explains a Microsoft sign-in problem passed back in the address', async () => {
    window.history.replaceState(null, '', '/?signin_error=no_account');
    mockApi({
      'GET /api/auth/me': () => ({ status: 401, body: {} }),
      'GET /api/auth/options': () => ({ status: 200, body: { microsoft: true } }),
    });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/no active SupportMain account/);
    window.history.replaceState(null, '', '/');
  });
});

describe('authenticator setup', () => {
  it('shows a QR code, turns MFA on with the first code, and shows recovery codes once', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `AAAA${i}-BBBBB`);
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'setup' } }),
      'POST /api/auth/mfa/setup': () => ({
        status: 200,
        body: { uri: 'otpauth://totp/x', secret: 'JBSWY3DPEHPK3PXP' },
      }),
      'POST /api/auth/mfa/setup/confirm': () => ({ status: 200, body: { recoveryCodes: codes } }),
    });
    render(<App />);
    expect(await screen.findByAltText('QR code for your authenticator app')).toBeTruthy();
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('6-digit code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    const list = await screen.findByRole('list', { name: 'Recovery codes' });
    expect(list.textContent).toContain('AAAA0-BBBBB');
    const next = screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    await userEvent.click(screen.getByLabelText('I have saved my recovery codes'));
    await userEvent.click(next);
    expect(
      await screen.findByRole('heading', { name: /^Good (morning|afternoon|evening) Ada!$/ }),
    ).toBeTruthy();
  });
});

describe('reset password page', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('sets a new password from the emailed link', async () => {
    window.history.replaceState(null, '', '/reset-password#token=org.tok');
    const fetchMock = mockApi({
      'POST /api/auth/password-reset/check': () => ({ status: 200, body: { usable: true } }),
      'POST /api/auth/password-reset/complete': () => ({ status: 204 }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('New password'), 'a-new-password');
    await userEvent.type(screen.getByLabelText('Type it again'), 'a-different-one');
    await userEvent.click(screen.getByRole('button', { name: 'Set new password' }));
    expect(screen.getByRole('alert').textContent).toBe('The two passwords don’t match.');
    const completeCalls = () =>
      fetchMock.mock.calls.filter((c) => c[0] === '/api/auth/password-reset/complete');
    expect(completeCalls()).toHaveLength(0);

    await userEvent.clear(screen.getByLabelText('Type it again'));
    await userEvent.type(screen.getByLabelText('Type it again'), 'a-new-password');
    await userEvent.click(screen.getByRole('button', { name: 'Set new password' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/password has been changed/);
    expect(JSON.parse(String(completeCalls()[0]![1]!.body))).toEqual({
      token: 'org.tok',
      password: 'a-new-password',
    });
  });

  it('says straight away when a link has expired, without a password form', async () => {
    window.history.replaceState(null, '', '/reset-password#token=org.tok');
    mockApi({
      'POST /api/auth/password-reset/check': () => ({ status: 200, body: { usable: false } }),
    });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /expired or has already been used/,
    );
    expect(screen.queryByLabelText('New password')).toBeNull();
  });

  it('shows the server’s message if the link expires while the page is open', async () => {
    window.history.replaceState(null, '', '/reset-password#token=org.tok');
    mockApi({
      'POST /api/auth/password-reset/check': () => ({ status: 200, body: { usable: true } }),
      'POST /api/auth/password-reset/complete': () => ({
        status: 400,
        body: { message: 'This reset link has expired or has already been used.' },
      }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('New password'), 'a-new-password');
    await userEvent.type(screen.getByLabelText('Type it again'), 'a-new-password');
    await userEvent.click(screen.getByRole('button', { name: 'Set new password' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/expired/);
  });
});

describe('admin screens', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  const support = { id: 'n1', parentId: null, kind: 'department', name: 'Support' };
  const desk = { id: 'n2', parentId: 'n1', kind: 'team', name: 'Service Desk' };
  const lerato = {
    id: 'u2',
    email: 'lerato@example.com',
    displayName: 'Lerato Mokoena',
    status: 'active',
    globalAdmin: false,
    memberOf: ['n2'],
    roles: [{ role: 'lead', nodeId: 'n1' }],
  };

  it('hides Admin from people with nothing to manage', async () => {
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n2: ['tickets.work'] } },
      }),
    });
    render(<App />);
    expect(
      await screen.findByRole('heading', { name: /^Good (morning|afternoon|evening) Ada!$/ }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Admin' })).toBeNull();
  });

  it('gives everyone Settings, saves the scrollbar choice on their profile, and keeps Admin for admins', async () => {
    let saved: unknown = null;
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n2: ['tickets.work'] } },
      }),
      'GET /api/user-settings': () => ({ status: 200, body: { nativeScrollbars: false } }),
      'PUT /api/user-settings': (init) => {
        saved = JSON.parse(String(init?.body));
        return { status: 200, body: saved };
      },
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('link', { name: 'Settings' }));
    expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Admin' })).toBeNull();
    const toggle = await screen.findByRole('switch', { name: /Use my browser’s scrollbars/ });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await userEvent.click(toggle);
    await waitFor(() => expect(saved).toEqual({ nativeScrollbars: true }));
    await waitFor(() =>
      expect(document.documentElement.hasAttribute('data-native-scrollbars')).toBe(true),
    );
  });

  it('moves the old Admin address to Settings, Admin and keeps the tab', async () => {
    window.history.replaceState(null, '', '/admin?tab=mail');
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/user-settings': () => ({ status: 200, body: { nativeScrollbars: false } }),
    });
    render(<App />);
    await waitFor(() => expect(window.location.pathname).toBe('/settings/admin'));
    expect(window.location.search).toBe('?tab=mail');
    const mail = await screen.findByRole('tab', { name: 'Mail' });
    expect(mail.getAttribute('aria-selected')).toBe('true');
  });

  it('shows a super admin the tree, its roles and members, and invites people', async () => {
    let invited: unknown = null;
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/tree': () => ({ status: 200, body: [desk, support] }),
      'GET /api/admin/people': () => ({ status: 200, body: [lerato] }),
      'GET /api/admin/people?screen=teams': () => ({ status: 200, body: [lerato] }),
      'POST /api/admin/people': (init) => {
        invited = JSON.parse(String(init?.body));
        return { status: 201, body: { id: 'u3' } };
      },
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('link', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('link', { name: 'Admin' }));
    // The organogram is the default view: departments come before the teams inside them.
    const items = (await screen.findAllByRole('listitem')).map((li) => li.textContent);
    expect(items[0]).toContain('Support');
    expect(items[1]).toContain('Service Desk');

    // The pencil opens a floating window for just that group.
    await userEvent.click(await screen.findByRole('button', { name: 'Settings for Support' }));
    expect(screen.getByRole('dialog', { name: 'Settings for Support' })).toBeTruthy();
    const managers = await screen.findByRole('region', { name: 'Managers' });
    expect(managers.textContent).toContain('Lerato Mokoena');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Settings for Support' })).toBeNull();

    await userEvent.click(screen.getByRole('tab', { name: 'People' }));
    await userEvent.type(screen.getByLabelText('Name'), 'New Person');
    await userEvent.type(screen.getByLabelText('Email address'), 'new@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect((await screen.findByRole('status')).textContent).toBe(
      'Invitation sent to new@example.com.',
    );
    expect(invited).toEqual({ email: 'new@example.com', displayName: 'New Person' });
  });

  it('gives each person one place, with one team lead per team, and moves people only from People', async () => {
    const projects = { id: 'n3', parentId: null, kind: 'department', name: 'Projects' };
    const field = { id: 'n4', parentId: 'n1', kind: 'team', name: 'Field' };
    const thabo = {
      ...lerato,
      id: 'u5',
      displayName: 'Thabo Nkosi',
      memberOf: ['n2'],
      roles: [{ role: 'team_lead', nodeId: 'n2' }],
    };
    const zanele = {
      ...lerato,
      id: 'u6',
      displayName: 'Zanele Khumalo',
      memberOf: ['n3'],
      roles: [{ role: 'coordinator', nodeId: 'n3' }],
    };
    const naledi = { ...lerato, id: 'u7', displayName: 'Naledi Zulu', memberOf: [], roles: [] };
    const boss = {
      ...lerato,
      id: 'u8',
      displayName: 'Bongani Dube',
      cLevel: true,
      memberOf: [],
      roles: [],
    };
    const everyone = [lerato, thabo, zanele, naledi, boss];
    const calls: string[] = [];
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/tree': () => ({ status: 200, body: [desk, support, projects, field] }),
      'GET /api/tree-settings': () => ({ status: 200, body: { coordinatorTeamSize: 10 } }),
      'GET /api/admin/people?screen=teams': () => ({ status: 200, body: everyone }),
      'GET /api/admin/people': () => ({ status: 200, body: everyone }),
      'POST /api/admin/tree/n4/members': (init) => {
        calls.push(`add ${JSON.parse(String(init?.body)).userId}`);
        return { status: 204 };
      },
      'DELETE /api/admin/tree/n3/members/u6': () => {
        calls.push('leave team n3');
        return { status: 204 };
      },
      'DELETE /api/admin/tree/n3/roles/coordinator/u6': () => {
        calls.push('leave role n3');
        return { status: 204 };
      },
    });
    window.history.replaceState(null, '', '/admin');
    render(<App />);
    // What a picker offers: click in the box and read the suggestions.
    const offered = async (region: HTMLElement, label: string) => {
      await userEvent.click(within(region).getByLabelText(label));
      const list = await screen.findByRole('listbox');
      const names = within(list)
        .getAllByRole('option')
        .map((o) => o.textContent);
      await userEvent.keyboard('{Escape}');
      return names;
    };
    const pick = (region: HTMLElement, label: string) =>
      Array.from(within(region).getByLabelText(label).querySelectorAll('option')).map(
        (o) => o.textContent,
      );
    const closeEditor = () => userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // C-level sits above the tree; only people with no place yet can join it.
    await userEvent.click(await screen.findByRole('button', { name: 'Settings for C-level' }));
    const cLevel = await screen.findByRole('region', { name: 'C-level' });
    expect(cLevel.textContent).toContain('Bongani Dube');
    expect(await offered(cLevel, 'Add to C-level')).toEqual([
      expect.stringContaining('Naledi Zulu'),
    ]);
    await closeEditor();
    // Only people with no place at all are offered as members, here and in every other team.
    await userEvent.click(await screen.findByRole('button', { name: 'Settings for Field' }));
    const members = await screen.findByRole('region', { name: 'Members' });
    expect(await offered(members, 'Add to Members')).toEqual([
      expect.stringContaining('Naledi Zulu'),
    ]);
    // A team lead comes from the team itself or from nobody's team yet.
    expect(
      await offered(screen.getByRole('region', { name: 'Team leads' }), 'Add to Team leads'),
    ).toEqual([expect.stringContaining('Naledi Zulu')]);
    // Nothing is applied until Save: pick Naledi as a member, confirm the pick, then Save.
    expect(calls).toEqual([]);
    const box = within(members).getByLabelText('Add to Members');
    await userEvent.click(box);
    await userEvent.type(box, 'Nal{Enter}{Enter}');
    expect(members.textContent).toContain('will be added');
    expect(calls).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toEqual(['add u7']));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Settings for Field' })).toBeNull(),
    );
    calls.length = 0;
    // Service Desk already has its team lead, so no second one can be added.
    await userEvent.click(
      screen.getByRole('button', { name: 'Settings for Service Desk members' }),
    );
    expect(
      within(screen.getByRole('region', { name: 'Team leads' })).queryByLabelText(
        'Add to Team leads',
      ),
    ).toBeNull();
    await closeEditor();

    // The organogram shows C-level at the top.
    expect(screen.getByLabelText('Organogram').textContent).toMatch(/^C-levelBongani Dube/);

    // Moving someone is done from People, Manage, behind a confirmation.
    await userEvent.click(screen.getByRole('tab', { name: 'People' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Manage Zanele Khumalo' }));
    const dialog = screen.getByRole('dialog', { name: 'Zanele Khumalo' });
    expect(dialog.textContent).toContain('Now in: Projects, Coordinator of Projects.');
    expect(pick(dialog, 'Move to team')).toEqual([
      'Choose a team…',
      'Support',
      'Support · Field',
      'Support · Service Desk',
    ]);
    await userEvent.selectOptions(within(dialog).getByLabelText('Move to team'), 'n4');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Move…' }));
    expect(dialog.textContent).toContain(
      'Move Zanele Khumalo to Field in Support? They’ll be taken out of: Projects, Coordinator of Projects.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep them where they are' }));
    expect(calls).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Move…' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Move them' }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.slice(0, 2).sort()).toEqual(['leave role n3', 'leave team n3']);
    expect(calls[2]).toBe('add u6');
  });

  it('lets a manager lock someone in their branch, and keeps disabled people apart', async () => {
    const calls: { path: string; body: unknown }[] = [];
    const johan = {
      ...lerato,
      id: 'u4',
      email: 'johan@example.com',
      displayName: 'Johan Botha',
      roles: [],
      canLock: true,
    };
    const thabo = { ...johan, id: 'u5', displayName: 'Thabo Nkosi', status: 'disabled' };
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n1: ['tree.manage', 'people.manage'] } },
      }),
      'GET /api/tree': () => ({ status: 200, body: [desk, support] }),
      'GET /api/admin/people': () => ({
        status: 200,
        body: [{ ...lerato, canLock: false }, johan, thabo],
      }),
      'POST /api/admin/people/u4/status': (init) => {
        calls.push({ path: 'u4', body: JSON.parse(String(init?.body)) });
        return { status: 204 };
      },
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('link', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('link', { name: 'Admin' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'People' }));
    const list = await screen.findByRole('list', { name: 'People' });
    // Only people the manager can lock are listed; disabled ones wait in their own list.
    expect(list.textContent).toContain('Johan Botha');
    expect(list.textContent).not.toContain('Lerato Mokoena');
    expect(list.textContent).not.toContain('Thabo Nkosi');
    expect(screen.getByRole('button', { name: /Disabled accounts \(1\)/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Manage Johan Botha' }));
    const dialog = screen.getByRole('dialog', { name: 'Johan Botha' });
    // Managers can't edit, reset or delete.
    expect(dialog.textContent).not.toContain('Delete account');
    expect(dialog.textContent).not.toContain('Send password reset');
    await userEvent.click(screen.getByRole('button', { name: 'Lock' }));
    await waitFor(() => expect(calls).toEqual([{ path: 'u4', body: { status: 'locked' } }]));
  });

  it('shows the whole branch in the organogram, cut at 3 names, and each group in its own window', async () => {
    const agents = ['A', 'B', 'C', 'D', 'E'].map((n, i) => ({
      ...lerato,
      id: `a${i}`,
      email: `${n.toLowerCase()}@example.com`,
      displayName: `Agent ${n}`,
      memberOf: ['n2'],
      roles: [],
    }));
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/tree': () => ({ status: 200, body: [desk, support] }),
      'GET /api/admin/people': () => ({ status: 200, body: [lerato, ...agents] }),
      'GET /api/admin/people?screen=teams': () => ({ status: 200, body: [lerato, ...agents] }),
    });
    window.history.replaceState(null, '', '/admin');
    render(<App />);
    const chart = await screen.findByLabelText('Organogram');
    expect(chart.textContent).toContain('Service Desk');
    expect(chart.textContent).toContain('Agent E');
    expect(chart.textContent).toContain('SupportLerato Mokoena · Manager');
    // Boxes show their first three names; the pencil window lists everyone in that group.
    await userEvent.click(
      screen.getByRole('button', { name: 'Settings for Service Desk members' }),
    );
    const editor = await screen.findByRole('dialog', { name: 'Settings for Service Desk' });
    expect(within(editor).getByRole('region', { name: 'Members' }).textContent).toContain(
      'Agent E',
    );
    await userEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
    // A department's window also has the tree controls: add below, move and remove.
    await userEvent.click(screen.getByRole('button', { name: 'Settings for Support' }));
    expect(screen.getByRole('dialog', { name: 'Settings for Support' }).textContent).toContain(
      'Add a team below Support',
    );
  });

  it('shows a read-only banner while viewing as someone, with a way to stop', async () => {
    let viewing = true;
    const admin = { id: 'u9', email: 'admin@example.com', displayName: 'The Admin' };
    mockApi({
      'GET /api/auth/me': () => ({
        status: 200,
        body: viewing
          ? { user, mfa: 'verified', viewingAs: { realUser: admin } }
          : { user: admin, mfa: 'verified' },
      }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: !viewing, nodes: {} } }),
      'GET /api/tree': () => ({ status: 200, body: [] }),
      'GET /api/admin/people': () => ({ status: 200, body: [] }),
      'GET /api/admin/people?screen=teams': () => ({ status: 200, body: [] }),
      'POST /api/view-as/stop': () => {
        viewing = false;
        return { status: 204 };
      },
    });
    render(<App />);
    expect((await screen.findByRole('status')).textContent).toContain(
      'You are viewing SupportMain as Ada Admin. This is read-only',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Stop viewing as Ada Admin' }));
    expect(await screen.findByRole('heading', { name: 'Admin' })).toBeTruthy();
    expect(screen.queryByText(/You are viewing SupportMain as/)).toBeNull();
  });

  it('says on the sign-in page when the account has been disabled', async () => {
    mockApi({
      'GET /api/auth/me': () => ({
        status: 401,
        body: {
          code: 'account_disabled',
          message: 'This account is disabled. Please contact your administrator.',
        },
      }),
      'GET /api/auth/options': () => ({ status: 200, body: { microsoft: false } }),
    });
    render(<App />);
    expect(
      await screen.findByText('This account is disabled. Please contact your administrator.'),
    ).toBeTruthy();
  });

  it('shows a welcome page for an invitation link', async () => {
    window.history.replaceState(null, '', '/welcome#token=org.tok');
    mockApi({
      'POST /api/auth/password-reset/check': () => ({ status: 200, body: { usable: true } }),
    });
    render(<App />);
    expect(await screen.findByText('Choose your password')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Set password' })).toBeTruthy();
  });

  it('generates a strong password to copy before setting it', async () => {
    window.history.replaceState(null, '', '/welcome#token=org.tok');
    let sent: unknown = null;
    mockApi({
      'POST /api/auth/password-reset/check': () => ({ status: 200, body: { usable: true } }),
      'POST /api/auth/password-reset/complete': (init) => {
        sent = JSON.parse(String(init?.body));
        return { status: 204 };
      },
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Generate a secure password' }));
    const generated = screen.getByTestId('generated-password').textContent ?? '';
    expect(generated.length).toBeGreaterThanOrEqual(16);
    expect((screen.getByLabelText('New password') as HTMLInputElement).value).toBe(generated);
    expect((screen.getByLabelText('Type it again') as HTMLInputElement).value).toBe(generated);
    expect(screen.getByText(/password manager before you continue/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    await waitFor(() => expect(sent).toEqual({ token: 'org.tok', password: generated }));
  });
});

describe('first-run setup', () => {
  it('creates the organisation and goes straight to authenticator setup', async () => {
    let sent: Record<string, string> = {};
    mockApi({
      'GET /api/setup': () => ({ status: 200, body: { needed: true } }),
      'GET /api/auth/me': () => ({ status: 401, body: {} }),
      'POST /api/setup': (init) => {
        sent = JSON.parse(String(init?.body)) as Record<string, string>;
        return { status: 201, body: { user, mfa: 'setup' } };
      },
      'POST /api/auth/mfa/setup': () => ({
        status: 200,
        body: { uri: 'otpauth://totp/x', secret: 'ABC' },
      }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Setup code'), 'ABCD-EFGH');
    await userEvent.type(screen.getByLabelText('Organisation name'), 'Byte Size IT');
    expect((screen.getByLabelText('Time zone') as HTMLSelectElement).value).toBe(
      'Africa/Johannesburg',
    );
    await userEvent.type(screen.getByLabelText('Your name'), 'Ada Admin');
    await userEvent.type(screen.getByLabelText('Your email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'a-long-enough-password');
    await userEvent.type(screen.getByLabelText('Type it again'), 'a-long-enough-password');
    await userEvent.click(screen.getByRole('button', { name: 'Create organisation' }));
    await waitFor(() => expect(screen.queryByLabelText('Setup code')).toBeNull());
    expect((await screen.findAllByText(/authenticator/i)).length).toBeGreaterThan(0);
    expect(sent).toMatchObject({ code: 'ABCD-EFGH', organisationName: 'Byte Size IT' });
  });
});

describe('your sessions', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('lists where you are signed in and signs another device out', async () => {
    let signedOut: string | null = null;
    const session = (id: string, current: boolean, userAgent: string) => ({
      id,
      createdAt: '2026-12-10T08:00:00Z',
      lastSeenAt: new Date().toISOString(),
      expiresAt: '2026-12-17T08:00:00Z',
      ipAddress: '192.0.2.10',
      userAgent,
      authMethod: 'password',
      current,
    });
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: false, nodes: {} } }),
      'GET /api/sessions': () => ({
        status: 200,
        body: [
          session('s1', true, 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36'),
          ...(signedOut ? [] : [session('s2', false, 'Mozilla/5.0 (iPhone) Safari/604.1')]),
        ],
      }),
      'POST /api/sessions/s2/sign-out': () => {
        signedOut = 's2';
        return { status: 204 };
      },
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Your menu: Ada Admin' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Your account' }));
    expect(await screen.findByText('Chrome on Windows')).toBeTruthy();
    expect(screen.getByText('This device')).toBeTruthy();
    expect(screen.getByText('Safari on iPhone')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Sign out Safari on iPhone' }));
    await waitFor(() => expect(screen.queryByText('Safari on iPhone')).toBeNull());
    expect(signedOut).toBe('s2');
  });
});

describe('app shell', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('shows the About dialog with the version and credit from the person’s menu', async () => {
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: false, nodes: {} } }),
    });
    render(<App />);
    // The credit is not in the everyday desk.
    await screen.findByRole('heading', { name: /^Good (morning|afternoon|evening) Ada!$/ });
    expect(screen.queryByRole('link', { name: 'Byte Size IT' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Your menu: Ada Admin' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'About SupportMain' }));
    const dialog = screen.getByRole('dialog', { name: 'About SupportMain' });
    expect(dialog.textContent).toMatch(/Version \d+\.\d+\.\d+/);
    expect(dialog.textContent).toContain('Byte Size IT (Pty) Ltd');
    expect(screen.getByRole('link', { name: 'Byte Size IT' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows Tickets to people who work tickets, and Admin only to those who manage', async () => {
    mockApi({
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n1: ['tickets.work'] } },
      }),
    });
    render(<App />);
    const nav = await screen.findAllByRole('navigation', { name: 'Main' });
    await waitFor(() => expect(nav[0]!.textContent).toContain('Tickets'));
    expect(nav[0]!.textContent).not.toContain('Admin');

    // The sidebar folds down to icons; the links keep their names for screen readers.
    await userEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }));
    expect(screen.getByRole('button', { name: 'Expand the sidebar' })).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Tickets' })[0]!.getAttribute('title')).toBe(
      'Tickets',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }));
  });
});

describe('audit log view', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('lists entries in plain words, filters them, and loads older ones', async () => {
    const requests: string[] = [];
    const entry = (id: string, extra: object) => ({
      id,
      occurredAt: '2026-12-10T10:00:00Z',
      actor: { id: 'u9', displayName: 'The Admin' },
      realActor: null,
      target: null,
      details: {},
      ipAddress: '192.0.2.10',
      ...extra,
    });
    const page = (url: string) => {
      requests.push(url);
      if (url.includes('before=')) {
        return { entries: [entry('e3', { action: 'setup.completed' })], next: null };
      }
      return {
        entries: [
          entry('e1', {
            action: 'role.granted',
            target: { type: 'user', id: 'u2', name: 'Lerato Mokoena' },
            details: { role: 'team_lead', nodeName: 'Service Desk' },
          }),
          entry('e2', {
            action: 'sign_in.failed',
            actor: null,
            details: { reason: 'unknown_email', email: 'x@example.com' },
          }),
        ],
        next: 'cursor|00000000-0000-4000-8000-000000000001',
      };
    };
    const routes = {
      'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/tree': () => ({ status: 200, body: [] }),
      'GET /api/admin/people': () => ({ status: 200, body: [] }),
      'GET /api/admin/people?screen=teams': () => ({ status: 200, body: [] }),
    } as Record<string, Handler>;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? 'GET'} ${url}`;
      if (url.startsWith('/api/admin/audit')) {
        return new Response(JSON.stringify(page(url)), { status: 200 });
      }
      if (key === 'GET /api/setup') return new Response(JSON.stringify({ needed: false }));
      // A route without a query string also answers that path with any query string.
      const handler = routes[key] ?? routes[key.split('?')[0]!];
      if (!handler) throw new Error(`Unexpected request: ${key}`);
      const { status, body } = handler(init);
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', '/admin');
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Audit log' }));
    const list = await screen.findByRole('list', { name: 'Audit log entries' });
    expect(list.textContent).toContain('The Admin: Gave someone a role · Lerato Mokoena');
    expect(list.textContent).toContain('Team lead · Service Desk');
    expect(list.textContent).toContain('Someone: Sign-in failed');
    expect(list.textContent).toContain('no account with that address · x@example.com');

    await userEvent.click(screen.getByRole('button', { name: 'Show older entries' }));
    expect(await screen.findByText(/Set up SupportMain/)).toBeTruthy();

    await userEvent.type(screen.getByLabelText('What'), 'role');
    await waitFor(() =>
      expect(requests.at(-1)).toBe('/api/admin/audit?actions=role.granted%2Crole.revoked'),
    );
    await userEvent.type(screen.getByLabelText('Person'), 'us');
    await waitFor(() => expect(requests.at(-1)).toContain('personText=us'));
    await userEvent.clear(screen.getByLabelText('What'));
    await userEvent.type(screen.getByLabelText('What'), 'zzzz');
    expect(await screen.findByText('Nothing matches these filters.')).toBeTruthy();
  });
});

describe('tickets', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  const team = { id: 'n1', name: 'Service desk' };
  const ticket = {
    id: 't1',
    reference: 'T-1001',
    subject: 'Printer offline',
    status: 'open',
    priority: 'medium',
    type: null,
    channel: 'agent',
    kind: 'service',
    requester: {
      id: 'r1',
      email: 'bob@client.example',
      displayName: 'Bob Client',
      company: { id: 'c1', name: 'Client Ltd' },
    },
    company: { id: 'c1', name: 'Client Ltd' },
    contacts: [],
    progress: null,
    timeSpentMinutes: 0,
    attachmentCount: 0,
    assignee: null,
    team,
    dueAt: null,
    tags: [],
    cc: [],
    followUpOf: null,
    unknownSender: false,
    createdAt: '2026-12-10T08:00:00Z',
    updatedAt: '2026-12-10T08:00:00Z',
    closedAt: null,
  };
  const signedIn = {
    'GET /api/auth/me': () => ({ status: 200, body: { user, mfa: 'verified' } }),
    'GET /api/access/me': () => ({
      status: 200,
      body: { globalAdmin: false, nodes: { n1: ['tickets.work'] } },
    }),
    'GET /api/tree': () => ({
      status: 200,
      body: [
        { id: 'd1', parentId: null, kind: 'department', name: 'Support' },
        { id: 'n1', parentId: 'd1', kind: 'team', name: 'Service desk' },
      ],
    }),
  };

  it('lists my open tickets first and switches views and searches through the address', async () => {
    window.history.replaceState(null, '', '/tickets');
    const fetchMock = mockApi({
      ...signedIn,
      'GET /api/tickets': () => ({ status: 200, body: { tickets: [ticket], next: null } }),
      'GET /api/tags': () => ({ status: 200, body: ['Network', 'Updates'] }),
    });
    render(<App />);
    expect(await screen.findByText('Printer offline')).toBeTruthy();
    const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls()).toContain(
      '/api/tickets?assignee=me&status=new%2Copen%2Creopened%2Cpending%2Con_hold',
    );
    // Only people who can assign see the Unassigned pool.
    const openMenu = () => userEvent.click(screen.getByLabelText('Change how tickets are shown'));
    await openMenu();
    expect(screen.queryByRole('menuitemradio', { name: 'Unassigned pool' })).toBeNull();

    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Closed' }));
    expect(window.location.search).toBe('?view=closed');
    await waitFor(() =>
      expect(urls()).toContain('/api/tickets?status=resolved%2Cclosed_no_response%2Cmerged'),
    );

    await userEvent.type(screen.getByLabelText('Search tickets'), 'printer');
    await waitFor(() =>
      expect(urls()).toContain(
        '/api/tickets?status=resolved%2Cclosed_no_response%2Cmerged&q=printer',
      ),
    );

    // Tags combine: tickets must carry every tag chosen.
    await userEvent.click(screen.getByLabelText('Filter by tags'));
    await userEvent.click(await screen.findByRole('button', { name: 'Network' }));
    await userEvent.click(screen.getByLabelText('Filter by tags'));
    await userEvent.click(await screen.findByRole('button', { name: 'Updates' }));
    await waitFor(() => expect(urls().at(-1)).toContain('&tag=Network%2CUpdates'));
  });

  it('cancels a ticket after asking, and then returns to the ticket list', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let current: Record<string, unknown> = { ...ticket };
    let cancelled = false;
    mockApi({
      ...signedIn,
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: current }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/history': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      // A manager or super admin, who can still see cancelled tickets.
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'POST /api/tickets/T-1001/cancel': () => {
        cancelled = true;
        current = { ...ticket, status: 'cancelled', requester: null };
        return { status: 200, body: current };
      },
    });
    render(<App />);
    // Choosing Cancelled as the status asks first.
    await userEvent.selectOptions(await screen.findByLabelText('Status'), 'cancelled');
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(cancelled).toBe(false);
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'cancelled');
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel ticket' }));
    await waitFor(() => expect(window.location.pathname).toBe('/tickets'));
    expect(cancelled).toBe(true);
  });

  it('checks time before sending a reply, and asks once before sending without time', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let clash = true;
    let sent: FormData | undefined;
    mockApi({
      ...signedIn,
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: ticket }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/history': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time/last-end': () => ({ status: 200, body: { endedAt: null } }),
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'POST /api/tickets/T-1001/time/check': () => ({
        status: 200,
        body: clash
          ? {
              ok: false,
              reason: 'That overlaps time you logged on T-1002.',
              clash: {
                reference: 'T-1002',
                startedAt: '2026-12-10T06:00:00Z',
                endedAt: '2026-12-10T07:00:00Z',
              },
            }
          : { ok: true },
      }),
      'POST /api/tickets/T-1001/messages': (init) => {
        sent = init?.body as FormData;
        return {
          status: 201,
          body: {
            id: 'm9',
            kind: 'note',
            body: 'x',
            isResolution: false,
            createdAt: '2026-12-10T09:00:00Z',
            author: { type: 'agent', id: 'u1', displayName: 'Ada Admin' },
            attachments: [],
          },
        };
      },
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Internal note' }));
    await userEvent.type(screen.getByLabelText('Internal note'), 'Swapped the toner');
    // A clash is shown, and nothing is sent, so the time can be changed first.
    await userEvent.click(screen.getByRole('button', { name: /note/ }));
    expect(await screen.findByText(/overlaps time you logged on T-1002/)).toBeTruthy();
    expect(sent).toBeUndefined();
    clash = false;
    await userEvent.click(screen.getByRole('button', { name: /note/ }));
    await waitFor(() => expect(sent).toBeDefined());
    expect(JSON.parse(String(sent!.get('time')))).toMatchObject({ onSite: false });
    // Without time, it asks once, and "Add note anyway" sends with no time.
    sent = undefined;
    await userEvent.type(screen.getByLabelText('Internal note'), 'Another thought');
    await userEvent.click(screen.getByLabelText('Log time with this message'));
    await userEvent.click(screen.getByRole('button', { name: /note/ }));
    expect(await screen.findByText('Add note without logging time?')).toBeTruthy();
    expect(sent).toBeUndefined();
    await userEvent.click(screen.getByRole('button', { name: 'Add note anyway' }));
    await waitFor(() => expect(sent).toBeDefined());
    expect(sent!.get('time')).toBeNull();
  });

  it("shows another team's ticket read-only", async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    mockApi({
      ...signedIn,
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: ticket }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      // Works tickets in another team only.
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { other: ['tickets.work'] } },
      }),
    });
    render(<App />);
    expect(
      await screen.findByText('You can view this ticket, but only its team can change it.'),
    ).toBeTruthy();
    expect((screen.getByLabelText('Status') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.queryByRole('tablist', { name: 'Message type' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Take it' })).toBeNull();
    expect(screen.queryByText('Add time entry')).toBeNull();
  });

  it('shows a ticket, lets an agent take it, change its status and log overnight time', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let current: Record<string, unknown> = { ...ticket };
    let logged: { startedAt: string; endedAt: string; onSite: boolean } | undefined;
    mockApi({
      ...signedIn,
      'GET /api/ticket-types': () => ({ status: 200, body: [{ id: 'ty1', name: 'Incident' }] }),
      // A team lead, who also sees the ticket's history.
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n1: ['tickets.work', 'reports.view'] } },
      }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: current }),
      'GET /api/tickets/T-1001/messages': () => ({
        status: 200,
        body: [
          {
            id: 'm1',
            kind: 'note',
            body: 'Checked the cable.',
            author: { type: 'agent', id: 'u1', displayName: 'Ada Admin' },
            isResolution: false,
            attachments: [],
            createdAt: '2026-12-10T08:05:00Z',
          },
        ],
      }),
      'GET /api/tickets/T-1001/history': () => ({
        status: 200,
        body: [
          {
            id: 'h1',
            occurredAt: '2026-12-10T08:00:00Z',
            actor: { id: 'u1', displayName: 'Ada Admin' },
            change: 'created',
            from: null,
            to: null,
          },
        ],
      }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time/last-end': () => ({ status: 200, body: { endedAt: null } }),
      'POST /api/tickets/T-1001/assign': (init) => {
        expect(JSON.parse(String(init?.body))).toEqual({ assigneeUserId: 'u1' });
        current = {
          ...current,
          assignee: { id: 'u1', displayName: 'Ada Admin' },
          updatedAt: '2026-12-10T08:10:00Z',
        };
        return { status: 200, body: current };
      },
      'GET /api/tags': () => ({ status: 200, body: ['Network', 'Server'] }),
      'PATCH /api/tickets/T-1001': (init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        current = { ...current, ...body, updatedAt: new Date().toISOString() };
        return { status: 200, body: current };
      },
      // The time is checked before the reply goes, so a clash can be fixed first.
      'POST /api/tickets/T-1001/time/check': () => ({ status: 200, body: { ok: true } }),
      'POST /api/tickets/T-1001/messages': (init) => {
        logged = JSON.parse(String((init?.body as FormData).get('time'))) as typeof logged;
        return {
          status: 201,
          body: {
            id: 'm9',
            kind: 'reply',
            body: 'Replaced the cable',
            isResolution: false,
            createdAt: '2026-12-10T09:00:00Z',
            author: { type: 'agent', id: 'u1', displayName: 'Ada Admin' },
            attachments: [],
          },
        };
      },
    });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Printer offline' })).toBeTruthy();
    expect(await screen.findByText('Checked the cable.')).toBeTruthy();
    // The history is folded away until asked for.
    expect(screen.queryByText('created the ticket')).toBeNull();
    await userEvent.click(screen.getByText('History'));
    expect(await screen.findByText('created the ticket')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Take it' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Take it' })).toBeNull());
    // The team shows its group too, so same-named teams can be told apart.
    expect(screen.getByText(/Ada Admin · Support › Service desk/)).toBeTruthy();

    await userEvent.selectOptions(screen.getByLabelText('Status'), 'pending');
    // Nothing is saved until the Save button is pressed.
    expect(current.status).not.toBe('pending');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(current.status).toBe('pending'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());

    // Tags already in use are suggested, and new ones can be added.
    await userEvent.click(screen.getByLabelText('Add a tag to tags'));
    await userEvent.click(await screen.findByRole('button', { name: 'Network' }));
    expect(await screen.findByRole('button', { name: 'Remove tag Network' })).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Add a tag to tags'), 'Firmware Updates{Enter}');
    expect(await screen.findByRole('button', { name: 'Remove tag Firmware Updates' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(current.tags).toEqual(['Network', 'Firmware Updates']));

    // An end time earlier than the start runs into the next day.
    await userEvent.clear(screen.getByLabelText('Day'));
    await userEvent.type(screen.getByLabelText('Day'), '2026-12-09');
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '22:00' } });
    // Changing the start keeps the duration the timer had counted, and moves the end.
    expect((screen.getByLabelText('Duration') as HTMLInputElement).value).toBe('0:01');
    expect((screen.getByLabelText('End') as HTMLInputElement).value).toBe('22:01');
    await userEvent.clear(screen.getByLabelText('End'));
    await userEvent.type(screen.getByLabelText('End'), '02:00');
    expect((screen.getByLabelText('Duration') as HTMLInputElement).value).toBe('4:00');
    expect(await screen.findByText(/^4 h, ending the next day/)).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: 'On-site' }));
    // The time is saved with the reply, as its context.
    await userEvent.type(screen.getByLabelText('Public reply'), 'Replaced the cable');
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(logged).toBeDefined());
    const hours = (Date.parse(logged!.endedAt) - Date.parse(logged!.startedAt)) / 3600000;
    expect(hours).toBe(4);
    expect(logged!.onSite).toBe(true);
  });

  it('lets a coordinator give a ticket to someone in the team', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let current: Record<string, unknown> = { ...ticket };
    let sent: unknown;
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n1: ['tickets.assign', 'tickets.work'] } },
      }),
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: current }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/teams/n1/agents': () => ({
        status: 200,
        body: [
          { id: 'u2', displayName: 'Thabo Nkosi' },
          { id: 'u1', displayName: 'Ada Admin' },
        ],
      }),
      'POST /api/tickets/T-1001/assign': (init) => {
        sent = JSON.parse(String(init?.body));
        current = {
          ...current,
          assignee: { id: 'u2', displayName: 'Thabo Nkosi' },
          updatedAt: new Date().toISOString(),
        };
        return { status: 200, body: current };
      },
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Assign…' }));
    expect((screen.getByLabelText('Team') as HTMLSelectElement).value).toBe('n1');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Thabo Nkosi' })).toBeTruthy());
    await userEvent.selectOptions(screen.getByLabelText('Person'), 'u2');
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() =>
      expect(sent).toEqual({ teamNodeId: 'n1', assigneeUserId: 'u2', schedule: null }),
    );
    expect(await screen.findByText(/Thabo Nkosi · Support › Service desk/)).toBeTruthy();
  });

  it('loads the people of another team when an admin picks it', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/tree': () => ({
        status: 200,
        body: [
          { id: 'd1', parentId: null, kind: 'department', name: 'Support' },
          { id: 'n1', parentId: 'd1', kind: 'team', name: 'Service desk' },
          { id: 'n2', parentId: 'd1', kind: 'team', name: 'Field Services' },
        ],
      }),
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({
        status: 200,
        body: { ...ticket, assignee: { id: 'u1', displayName: 'Ada Admin' } },
      }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/teams/n1/agents': () => ({
        status: 200,
        body: [{ id: 'u1', displayName: 'Ada Admin' }],
      }),
      'GET /api/teams/n2/agents': () => ({
        status: 200,
        body: [{ id: 'u3', displayName: 'Johan Botha' }],
      }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Reassign…' }));
    await userEvent.selectOptions(screen.getByLabelText('Team'), 'n2');
    expect(await screen.findByRole('option', { name: 'Johan Botha' })).toBeTruthy();
  });

  it('creates a ticket given straight to someone in the team', async () => {
    window.history.replaceState(null, '', '/tickets');
    let sent: Record<string, unknown> | undefined;
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n1: ['tickets.assign', 'tickets.work'] } },
      }),
      'GET /api/tickets': () => ({ status: 200, body: { tickets: [], next: null } }),
      'GET /api/ticket-types': () => ({ status: 200, body: [{ id: 'ty1', name: 'Question' }] }),
      'GET /api/teams/n1/agents': () => ({
        status: 200,
        body: [
          { id: 'u1', displayName: 'Ada Admin' },
          { id: 'u2', displayName: 'Thabo Nkosi' },
        ],
      }),
      'POST /api/tickets': (init) => {
        sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return { status: 201, body: { ...ticket, reference: 'T-1002' } };
      },
      'GET /api/tickets/T-1002': () => ({ status: 200, body: { ...ticket, reference: 'T-1002' } }),
      'GET /api/tickets/T-1002/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1002/time': () => ({ status: 200, body: [] }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /New ticket/ }));
    await userEvent.type(screen.getByLabelText('Subject'), 'Router down');
    await userEvent.type(screen.getByLabelText('Requester’s email address'), 'bob@client.example');
    await userEvent.selectOptions(screen.getByLabelText('Team'), 'n1');
    // A type must be chosen.
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Type' }), 'ty1');
    // Yourself first, then the others who work the team.
    expect(await screen.findByRole('option', { name: 'Me (Ada Admin)' })).toBeTruthy();
    await screen.findByRole('option', { name: 'Thabo Nkosi' });
    await userEvent.selectOptions(screen.getByLabelText('Assign to'), 'u2');
    await userEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() =>
      expect(sent).toMatchObject({ teamNodeId: 'n1', assigneeUserId: 'u2', typeId: 'ty1' }),
    );
  });

  const company = {
    id: 'c1',
    name: 'Client Ltd',
    notes: null,
    archived: false,
    domains: [],
    contacts: [
      { id: 'r1', email: 'bob@client.example', displayName: 'Bob Client', phone: null, vip: false },
      { id: 'r2', email: 'sue@client.example', displayName: 'Sue Client', phone: null, vip: false },
    ],
  };
  const projectTypes = [
    { id: 'ty1', name: 'Incident' },
    { id: 'tp', name: 'Project', project: true },
  ];

  it('locks a project ticket’s type and edits its company contacts with the Save button', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let current: Record<string, unknown> = {
      ...ticket,
      kind: 'project',
      type: { id: 'tp', name: 'Project' },
      requester: null,
      contacts: [{ id: 'r1', email: 'bob@client.example', displayName: 'Bob Client' }],
      tags: ['Project'],
    };
    let sent: Record<string, unknown> | undefined;
    mockApi({
      ...signedIn,
      // Even a super admin can't move a ticket to or from the Project type.
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/ticket-types': () => ({ status: 200, body: projectTypes }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: current }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/history': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/plan': () => ({
        status: 200,
        body: {
          phases: [],
          done: 0,
          total: 0,
          percent: 0,
          canEdit: true,
          canReopen: true,
          canBill: true,
        },
      }),
      'GET /api/customers/c1': () => ({ status: 200, body: company }),
      'GET /api/customers': () => ({ status: 200, body: [] }),
      'PATCH /api/tickets/T-1001': (init) => {
        sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        current = {
          ...current,
          contacts: company.contacts.map(({ id, email, displayName }) => ({
            id,
            email,
            displayName,
          })),
        };
        return { status: 200, body: current };
      },
    });
    render(<App />);
    const properties = await screen.findByRole('region', { name: 'Properties' });
    expect(within(properties).queryByRole('combobox', { name: 'Type' })).toBeNull();
    expect(within(properties).getByLabelText('Type').textContent).toBe('Project');
    // The company and its mail contacts stand in for the requester.
    expect(within(properties).queryByText('Requester')).toBeNull();
    expect(within(properties).getByText('Client Ltd')).toBeTruthy();
    const sue = await within(properties).findByRole('checkbox', { name: /Sue Client/ });
    expect(
      (within(properties).getByRole('checkbox', { name: /Bob Client/ }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    await userEvent.click(sue);
    // Nothing is saved until the Save button is pressed.
    expect(sent).toBeUndefined();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toEqual({ contactIds: ['r1', 'r2'], companyId: 'c1' }));
  });

  it('shows a project’s plan: ticking a subtask, booking time and adding a phase', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    const sub = (over: Record<string, unknown>) => ({
      id: 's1',
      title: 'Pull cable',
      done: false,
      doneAt: null,
      owner: null,
      ownerExternal: null,
      dueDate: null,
      dueTime: null,
      scheduledStart: null,
      scheduledEnd: null,
      remindMinutes: null,
      ...over,
    });
    const planOf = (subtasks: unknown[], done: number) => ({
      phases: [
        {
          id: 'p1',
          name: 'Cabling',
          subtasks,
          done,
          total: subtasks.length,
          complete: done === subtasks.length,
        },
      ],
      done,
      total: subtasks.length,
      percent: Math.round((done / subtasks.length) * 100),
      canEdit: true,
      canReopen: true,
      canBill: true,
    });
    let plan = planOf(
      [
        sub({ owner: { id: 'u1', displayName: 'Ada Admin' } }),
        sub({ id: 's2', title: 'Label ports', ownerExternal: 'Acme IT', dueDate: '2026-12-24' }),
      ],
      0,
    );
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const record = (path: string) => (init?: RequestInit) => {
      sent.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return { status: 200, body: plan };
    };
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/ticket-types': () => ({ status: 200, body: projectTypes }),
      'GET /api/tickets/T-1001': () => ({
        status: 200,
        body: {
          ...ticket,
          kind: 'project',
          type: { id: 'tp', name: 'Project' },
          tags: ['Project'],
        },
      }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/history': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/colleagues': () => ({ status: 200, body: [] }),
      'GET /api/customers/c1': () => ({ status: 200, body: company }),
      'GET /api/tickets/T-1001/plan': () => ({ status: 200, body: plan }),
      'GET /api/user-settings': () => ({
        status: 200,
        body: { nativeScrollbars: false, planView: 'list' },
      }),
      'POST /api/tickets/T-1001/plan/subtasks/s1/complete': (init) => {
        sent.push({
          path: 'tick',
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        plan = planOf(
          [
            sub({ done: true, owner: { id: 'u1', displayName: 'Ada Admin' } }),
            sub({
              id: 's2',
              title: 'Label ports',
              ownerExternal: 'Acme IT',
              dueDate: '2026-12-24',
            }),
          ],
          1,
        );
        return { status: 200, body: plan };
      },
      'PUT /api/tickets/T-1001/plan/subtasks/s1/booking': record('book'),
      'POST /api/tickets/T-1001/plan/phases': record('phase'),
    });
    render(<App />);
    const section = await screen.findByRole('region', { name: 'Plan' });
    await within(section).findByText('Pull cable');
    expect(within(section).getByText(/0% · 0 of 2 subtasks/)).toBeTruthy();
    // Project roles also get the internal billing report, as CSV and PDF.
    expect(within(section).getByRole('link', { name: 'CSV' }).getAttribute('href')).toBe(
      '/api/tickets/T-1001/plan/billing.csv',
    );
    expect(within(section).getByRole('link', { name: 'PDF' })).toBeTruthy();
    // An outside owner is a label, with its due date.
    expect(within(section).getByText('Acme IT')).toBeTruthy();
    expect(within(section).getByText(/Due 24 Dec/)).toBeTruthy();

    // Only the agent who owns a subtask gets the Book time button.
    expect(within(section).queryByRole('button', { name: 'Book time for Label ports' })).toBeNull();
    await userEvent.click(
      within(section).getByRole('button', { name: 'Book time for Pull cable' }),
    );
    const form = await screen.findByRole('form', { name: 'Book time for Pull cable' });
    // Reminded 15 minutes before by default.
    expect((within(form).getByLabelText('Reminder') as HTMLSelectElement).value).toBe('15');
    await userEvent.click(within(form).getByRole('button', { name: 'Book it' }));
    await waitFor(() => expect(sent.find((s) => s.path === 'book')).toBeTruthy());
    const booking = sent.find((s) => s.path === 'book')!.body.booking as {
      start: string;
      end: string;
      remindMinutes: number;
    };
    expect(booking.remindMinutes).toBe(15);
    expect(Date.parse(booking.end) - Date.parse(booking.start)).toBe(3_600_000);

    // There is no tick box: completing needs a note, with optional time.
    expect(within(section).queryByRole('checkbox')).toBeNull();
    await userEvent.click(
      within(section).getByRole('button', { name: 'Mark Pull cable complete' }),
    );
    const completing = await screen.findByRole('form', { name: 'Complete Pull cable' });
    await userEvent.click(within(completing).getByRole('button', { name: 'Mark complete' }));
    expect(sent.find((s) => s.path === 'tick')).toBeUndefined();
    await userEvent.type(within(completing).getByLabelText('Completion note'), 'All good');
    await userEvent.type(within(completing).getByLabelText('Minutes spent'), '45');
    await userEvent.click(within(completing).getByRole('button', { name: 'Mark complete' }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        path: 'tick',
        body: { note: 'All good', time: { minutes: 45, billable: true }, phaseNote: null },
      }),
    );
    // Once complete it can't be undone here; managers get a Reopen button.
    expect(await within(section).findByRole('button', { name: 'Reopen Pull cable' })).toBeTruthy();
    await within(section).findByText(/50% · 1 of 2 subtasks/);

    await userEvent.type(within(section).getByLabelText('New phase name'), 'Handover');
    await userEvent.click(within(section).getByRole('button', { name: 'Add phase' }));
    await waitFor(() => expect(sent).toContainEqual({ path: 'phase', body: { name: 'Handover' } }));
  });

  it('needs time above 0 minutes to complete a subtask when Admin, Time says so, and applies a template', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    const subtask = {
      id: 's1',
      title: 'Pull cable',
      done: false,
      started: false,
      onHold: false,
      doneAt: null,
      owner: null,
      ownerExternal: null,
      dueDate: null,
      dueTime: null,
      scheduledStart: null,
      scheduledEnd: null,
      remindMinutes: null,
    };
    const plan = {
      phases: [
        { id: 'p1', name: 'Cabling', subtasks: [subtask], done: 0, total: 1, complete: false },
      ],
      done: 0,
      total: 1,
      percent: 0,
      canEdit: true,
      canReopen: true,
      canBill: true,
      timeRequired: true,
    };
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/ticket-types': () => ({ status: 200, body: projectTypes }),
      'GET /api/tickets/T-1001': () => ({
        status: 200,
        body: {
          ...ticket,
          kind: 'project',
          type: { id: 'tp', name: 'Project' },
          tags: ['Project'],
        },
      }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/history': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/colleagues': () => ({ status: 200, body: [] }),
      'GET /api/customers/c1': () => ({ status: 200, body: company }),
      'GET /api/tickets/T-1001/plan': () => ({ status: 200, body: plan }),
      'GET /api/user-settings': () => ({
        status: 200,
        body: { nativeScrollbars: false, planView: 'list' },
      }),
      'GET /api/project-templates': () => ({
        status: 200,
        body: [
          {
            id: 'tm1',
            name: 'Office move',
            phaseCount: 3,
            subtaskCount: 9,
            createdByName: 'Ada Admin',
            createdAt: '2026-12-26T10:00:00Z',
            canDelete: true,
          },
        ],
      }),
      'POST /api/tickets/T-1001/plan/subtasks/s1/complete': (init) => {
        sent.push({
          path: 'tick',
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return { status: 200, body: plan };
      },
      'POST /api/tickets/T-1001/plan/apply-template': (init) => {
        sent.push({
          path: 'apply',
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return { status: 200, body: plan };
      },
    });
    render(<App />);
    const section = await screen.findByRole('region', { name: 'Plan' });
    await within(section).findByText('Pull cable');
    await userEvent.click(
      within(section).getByRole('button', { name: 'Mark Pull cable complete' }),
    );
    const completing = await screen.findByRole('form', { name: 'Complete Pull cable' });
    expect(within(completing).getByText(/Time spent \(compulsory\)/)).toBeTruthy();
    await userEvent.type(within(completing).getByLabelText('Completion note'), 'Done');
    await userEvent.click(within(completing).getByRole('button', { name: 'Mark complete' }));
    expect(await within(completing).findByRole('alert')).toHaveProperty(
      'textContent',
      'Time spent is compulsory. Enter more than 0 minutes.',
    );
    expect(sent.find((x) => x.path === 'tick')).toBeUndefined();
    await userEvent.type(within(completing).getByLabelText('Minutes spent'), '10');
    await userEvent.click(within(completing).getByRole('button', { name: 'Mark complete' }));
    await waitFor(() =>
      expect(sent).toContainEqual({
        path: 'tick',
        body: { note: 'Done', time: { minutes: 10, billable: true }, phaseNote: null },
      }),
    );

    // Templates: pick one from the list to add its phases at the end of the plan.
    await userEvent.click(within(section).getByRole('button', { name: /Apply template/ }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Office move');
    expect(within(dialog).getByText(/3 phases, 9 subtasks · saved by Ada Admin/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(sent).toContainEqual({ path: 'apply', body: { templateId: 'tm1' } }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('never offers the Project type when editing a service ticket', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({ status: 200, body: { globalAdmin: true, nodes: {} } }),
      'GET /api/ticket-types': () => ({ status: 200, body: projectTypes }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: ticket }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/history': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
    });
    render(<App />);
    const type = await screen.findByRole('combobox', { name: 'Type' });
    await within(type).findByRole('option', { name: 'Incident' });
    expect(within(type).queryByRole('option', { name: 'Project' })).toBeNull();
    expect(screen.getByText('Bob Client')).toBeTruthy();
  });

  it('creates a project ticket for a company, with mail contacts and no requester', async () => {
    window.history.replaceState(null, '', '/tickets');
    let sent: Record<string, unknown> | undefined;
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, projects: true, nodes: { n1: ['tickets.work'] } },
      }),
      'GET /api/tickets': () => ({ status: 200, body: { tickets: [], next: null } }),
      'GET /api/ticket-types': () => ({ status: 200, body: projectTypes }),
      'GET /api/customers': () => ({
        status: 200,
        body: [
          {
            id: 'c1',
            name: 'Client Ltd',
            domains: ['client.example'],
            contactCount: 2,
            vipCount: 0,
            archived: false,
          },
          {
            id: 'c2',
            name: 'Other Co',
            domains: [],
            contactCount: 0,
            vipCount: 0,
            archived: false,
          },
        ],
      }),
      'GET /api/customers/c1': () => ({ status: 200, body: company }),
      'POST /api/tickets': (init) => {
        sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return { status: 201, body: { ...ticket, reference: 'T-1002' } };
      },
      'GET /api/tickets/T-1002': () => ({ status: 200, body: { ...ticket, reference: 'T-1002' } }),
      'GET /api/tickets/T-1002/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1002/time': () => ({ status: 200, body: [] }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /New ticket/ }));
    await userEvent.type(screen.getByLabelText('Subject'), 'Office move');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Type' }), 'tp');
    // The requester fields give way to the company.
    expect(screen.queryByLabelText('Requester’s email address')).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Team'), 'n1');
    // A company is required.
    await userEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    expect(await screen.findByText('Choose the customer company for this project.')).toBeTruthy();
    expect(sent).toBeUndefined();
    // Tab completes the typed name, Enter picks it.
    const box = screen.getByRole('combobox', { name: 'Company' });
    await userEvent.type(box, 'cl');
    await userEvent.keyboard('{Tab}{Enter}');
    await userEvent.click(await screen.findByRole('checkbox', { name: /Bob Client/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
    await waitFor(() =>
      expect(sent).toMatchObject({ typeId: 'tp', companyId: 'c1', contactIds: ['r1'] }),
    );
    expect(sent).not.toHaveProperty('requesterEmail');
  });

  it('lets the agent on a ticket escalate it back to the team with a note', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let current: Record<string, unknown> = {
      ...ticket,
      assignee: { id: 'u1', displayName: 'Ada Admin' },
    };
    let sent: unknown;
    mockApi({
      ...signedIn,
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: current }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'POST /api/tickets/T-1001/escalate': (init) => {
        sent = JSON.parse(String(init?.body));
        current = { ...current, assignee: null, updatedAt: new Date().toISOString() };
        return { status: 201, body: current };
      },
    });
    render(<App />);
    // A plain agent can't hand tickets out, but can escalate their own.
    await screen.findByRole('button', { name: 'Escalate…' });
    expect(screen.queryByRole('button', { name: 'Assign…' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Escalate…' }));
    await userEvent.type(screen.getByLabelText('Why is it being escalated?'), 'Needs on-site work');
    await userEvent.click(screen.getByRole('button', { name: 'Escalate' }));
    await waitFor(() => expect(sent).toEqual({ note: 'Needs on-site work' }));
    expect(await screen.findByText(/Nobody yet · Support › Service desk/)).toBeTruthy();
  });

  it('books a time when assigning, and shows it in the Upcoming panel on Home', async () => {
    window.history.replaceState(null, '', '/tickets/T-1001');
    let current: Record<string, unknown> = { ...ticket };
    let sent: { schedule?: { start: string; end: string } } | undefined;
    mockApi({
      ...signedIn,
      'GET /api/access/me': () => ({
        status: 200,
        body: { globalAdmin: false, nodes: { n1: ['tickets.assign', 'tickets.work'] } },
      }),
      'GET /api/ticket-types': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001': () => ({ status: 200, body: current }),
      'GET /api/tickets/T-1001/messages': () => ({ status: 200, body: [] }),
      'GET /api/tickets/T-1001/time': () => ({ status: 200, body: [] }),
      'GET /api/teams/n1/agents': () => ({
        status: 200,
        body: [{ id: 'u1', displayName: 'Ada Admin' }],
      }),
      'POST /api/tickets/T-1001/assign': (init) => {
        sent = JSON.parse(String(init?.body)) as typeof sent;
        current = {
          ...current,
          assignee: { id: 'u1', displayName: 'Ada Admin' },
          scheduledStart: sent!.schedule!.start,
          scheduledEnd: sent!.schedule!.end,
          updatedAt: new Date().toISOString(),
        };
        return { status: 200, body: current };
      },
      'GET /api/tickets': () => ({ status: 200, body: { tickets: [current], next: null } }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Assign…' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Ada Admin' })).toBeTruthy());
    await userEvent.selectOptions(screen.getByLabelText('Person'), 'u1');
    const day = new Date();
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    await userEvent.type(screen.getByLabelText('Scheduled day'), date);
    await userEvent.type(screen.getByLabelText('Start', { selector: '#schedule-start' }), '23:00');
    expect(
      (screen.getByLabelText('Duration', { selector: '#schedule-duration' }) as HTMLInputElement)
        .value,
    ).toBe('0:30');
    await userEvent.clear(screen.getByLabelText('Duration', { selector: '#schedule-duration' }));
    await userEvent.type(
      screen.getByLabelText('Duration', { selector: '#schedule-duration' }),
      '2:00',
    );
    // The end fills itself in.
    expect(
      (screen.getByLabelText('End', { selector: '#schedule-end' }) as HTMLInputElement).value,
    ).toBe('01:00');
    // An end before the start runs into the next day.
    expect(screen.getByText('Runs into the next day.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(sent?.schedule).toBeDefined());
    const hours = (Date.parse(sent!.schedule!.end) - Date.parse(sent!.schedule!.start)) / 3_600_000;
    expect(hours).toBe(2);
    expect(await screen.findByText(/^Scheduled /)).toBeTruthy();

    // Home keeps only the personal Upcoming list, with the booking under Today.
    await userEvent.click(screen.getAllByRole('link', { name: 'Home' })[0]!);
    const panel = await screen.findByRole('region', { name: 'Upcoming' });
    await waitFor(() => expect(panel.textContent).toContain('Printer offline'));
    expect(panel.textContent).toContain('Today');
    // The month calendar marks today, and today has something scheduled.
    const todayCell = panel.querySelector('[aria-current="date"]')!;
    expect(todayCell.getAttribute('aria-label')).toContain('today, something scheduled');
  });
});
