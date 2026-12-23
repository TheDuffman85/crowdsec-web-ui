import { useAuthMock } from './harness';
import { SettingsRouter } from './router';
import { describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Settings } from '../../Settings';
import { fetchConfig } from '../../../lib/api';

const adminAuth = {
  authEnabled: true,
  setupRequired: false,
  authenticated: true,
  user: { userId: 1, username: 'admin', role: 'admin' },
  authMethod: 'password',
  oidcEnabled: true,
  passwordLoginDisabled: false,
  passkeysEnabled: false,
  hasPassword: true,
  totpEnabled: false,
  loading: false,
  refresh: vi.fn(),
  login: vi.fn(),
  setup: vi.fn(),
  logout: vi.fn(),
};

const users = [
  { id: 1, username: 'admin', role: 'admin', source: 'local', disabled: false, passwordChangeRequired: false, totpEnabled: false, passkeyCount: 0, createdAt: '2026-01-01T00:00:00.000Z', current: true },
  { id: 2, username: 'viewer', role: 'read-only', source: 'local', disabled: false, passwordChangeRequired: true, totpEnabled: true, passkeyCount: 2, createdAt: '2026-01-02T00:00:00.000Z', current: false },
  { id: 3, username: 'sso-user', role: 'admin', source: 'oidc', disabled: false, passwordChangeRequired: false, totpEnabled: false, passkeyCount: 0, createdAt: '2026-01-03T00:00:00.000Z', lastLoginAt: '2026-01-05T08:30:00.000Z', lastLoginMethod: 'oidc', current: false },
];

function mockAdminConfig(canManage = true, instances?: Array<{ id: string; name: string }>) {
  vi.mocked(fetchConfig).mockResolvedValue({
    ...(instances ? {
      instances: instances.map((instance) => ({
        ...instance,
        lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
        sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
        prometheus: [],
      })),
    } : {}),
    lookback_period: '1h',
    lookback_hours: 1,
    lookback_days: 1,
    refresh_interval: 30000,
    current_interval_name: '30s',
    lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
    sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
    simulations_enabled: true,
    machine_features_enabled: false,
    origin_features_enabled: false,
    permissions: {
      mode: canManage ? 'admin' : 'read-only',
      can_manage_enforcement: canManage,
      can_manage_settings: canManage,
    },
  });
}

function stubUsersFetch(listed = users) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith('/api/auth/users') && method === 'GET') return Response.json({ users: listed, totpManagedByConfig: false });
    if (url.endsWith('/api/auth/users') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { username: string; role: string };
      return Response.json({
        status: 'ok',
        user: { ...users[1], id: 4, username: body.username, role: body.role, totpEnabled: false, passkeyCount: 0 },
      }, { status: 201 });
    }
    if (url.endsWith('/api/auth/users/3') && method === 'DELETE') return Response.json({ status: 'ok' });
    if (url.endsWith('/api/auth/users/2') && method === 'PATCH') {
      return Response.json({ status: 'ok', user: { ...users[1], ...JSON.parse(String(init?.body)) } });
    }
    if (url.includes('/api/auth/settings')) return Response.json({ hasPassword: true, passkeysAvailable: false, authMethod: 'password' });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Settings users', () => {
  test('hides the Users tab from read-only users', async () => {
    useAuthMock.mockReturnValue({ ...adminAuth, user: { userId: 2, username: 'viewer', role: 'read-only' } });
    mockAdminConfig(false);
    stubUsersFetch();

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);

    expect(await screen.findByRole('tab', { name: 'pages.settings.account' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Authentication' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'pages.settings.users' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'pages.settings.account' })).toHaveAttribute('aria-selected', 'true');
  });

  test('lists local and OIDC users with the actions each allows', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig();
    stubUsersFetch();

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);

    const own = await screen.findByTestId('settings-user-admin');
    expect(within(own).getByText('pages.settings.userYou')).toBeInTheDocument();
    // Your own account shows its role but has no controls here.
    expect(within(own).queryByRole('combobox')).not.toBeInTheDocument();
    expect(within(own).getByTestId('settings-user-role-admin')).toHaveTextContent('pages.settings.userRoleAdmin');
    expect(within(own).queryByRole('button', { name: 'pages.settings.userActionsFor' })).not.toBeInTheDocument();

    const viewer = screen.getByTestId('settings-user-viewer');
    expect(within(viewer).getByText('pages.settings.userPasswordChangePending')).toBeInTheDocument();
    expect(within(viewer).getByRole('combobox')).toBeEnabled();
    expect(within(within(viewer).getByRole('combobox')).getAllByRole('option').map((option) => option.getAttribute('value')))
      .toEqual(['admin', 'operator', 'read-only']);
    await user.click(within(viewer).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    let menu = within(viewer).getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'pages.settings.resetUserPassword' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'pages.settings.resetUserMfa' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'pages.settings.disableUser' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'pages.settings.deleteUser' })).toBeEnabled();

    // OIDC users get their role from the identity provider and can only be deleted.
    const oidc = screen.getByTestId('settings-user-sso-user');
    expect(within(oidc).getByText('pages.settings.userSourceOidc')).toBeInTheDocument();
    expect(within(oidc).queryByRole('combobox')).not.toBeInTheDocument();
    expect(within(oidc).getByTestId('settings-user-role-sso-user')).toHaveTextContent('pages.settings.userRoleAdmin');
    expect(within(oidc).getByTestId('settings-user-last-login-sso-user')).toHaveTextContent('pages.settings.userLastLogin');
    expect(within(viewer).getByTestId('settings-user-last-login-viewer')).toHaveTextContent('pages.settings.userLastLoginNever');
    await user.click(within(oidc).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    expect(within(viewer).queryByRole('menu')).not.toBeInTheDocument();
    menu = within(oidc).getByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(1);
    expect(within(menu).getByRole('menuitem', { name: 'pages.settings.deleteUser' })).toBeEnabled();
  });

  test('shows a linked account with both roles and removes its SSO link', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig();
    const oidcLink = { issuer: 'https://idp.example.com', username: 'alice', role: 'admin', method: 'username', linkedAt: '2026-01-04T00:00:00.000Z' };
    const fetchMock = stubUsersFetch();
    const usersFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/users') && !init?.method) return Response.json({ users: [users[0], { ...users[1], oidcLink }] });
      if (url.endsWith('/api/auth/users/2/unlink-oidc')) return Response.json({ status: 'ok', user: { ...users[1], oidcLink: null } });
      return usersFetch(input, init);
    });

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);

    const viewer = await screen.findByTestId('settings-user-viewer');
    expect(within(viewer).getByText('pages.settings.userSourceLinked')).toBeInTheDocument();
    expect(within(viewer).getByText('pages.settings.userLinkedByUsername')).toBeInTheDocument();
    expect(within(viewer).getByText('pages.settings.userLinkedIdentity')).toBeInTheDocument();
    expect(within(viewer).getByRole('combobox')).toBeEnabled();

    await user.click(within(viewer).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    await user.click(within(viewer).getByRole('menuitem', { name: 'pages.settings.removeUserOidcLink' }));
    expect(await screen.findByText('pages.settings.removeUserOidcLinkDescription')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'pages.settings.removeUserOidcLink' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/auth/users/2/unlink-oidc'), expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(within(screen.getByTestId('settings-user-viewer')).getByText('pages.settings.userSourceLocal')).toBeInTheDocument());
  });

  test('disconnects the Telegram account of a user', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig();
    const fetchMock = stubUsersFetch();
    const usersFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const telegram = { name: 'Alice', username: 'alice', linkedAt: '2026-01-04T00:00:00.000Z' };
      if (url.endsWith('/api/auth/users') && !init?.method) return Response.json({ users: [users[0], { ...users[1], telegram }] });
      if (url.endsWith('/api/auth/users/2/telegram-disconnect')) return Response.json({ status: 'ok', user: users[1] });
      return usersFetch(input, init);
    });

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);

    const viewer = await screen.findByTestId('settings-user-viewer');
    expect(within(viewer).getByText('Telegram')).toBeInTheDocument();
    await user.click(within(viewer).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    await user.click(within(viewer).getByRole('menuitem', { name: 'pages.settings.telegramLink.disconnect' }));
    expect(await screen.findByText('pages.settings.telegramLink.disconnectUserDescription')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'pages.settings.telegramLink.disconnect' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/auth/users/2/telegram-disconnect'), expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(within(screen.getByTestId('settings-user-viewer')).queryByText('Telegram')).not.toBeInTheDocument());
  });

  test('creates users, changes roles and deletes OIDC users', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig();
    const fetchMock = stubUsersFetch();

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);
    await screen.findByTestId('settings-user-viewer');

    await user.click(screen.getByRole('button', { name: 'pages.settings.addUser' }));
    const dialog = await screen.findByRole('dialog', { name: 'pages.settings.addUser' });
    await user.type(within(dialog).getByLabelText('pages.login.username'), 'operator');
    await user.type(within(dialog).getByLabelText('pages.settings.initialPassword'), 'Initial123');
    await user.selectOptions(within(dialog).getByLabelText('pages.settings.userRole'), 'admin');
    await user.click(within(dialog).getByRole('button', { name: 'pages.settings.createUser' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/users'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ username: 'operator', password: 'Initial123', role: 'admin', requirePasswordChange: true }),
      }),
    ));
    expect(await screen.findByTestId('settings-user-operator')).toBeInTheDocument();

    await user.selectOptions(within(screen.getByTestId('settings-user-viewer')).getByRole('combobox'), 'admin');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/users/2'),
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ role: 'admin' }) }),
    ));

    const oidc = screen.getByTestId('settings-user-sso-user');
    await user.click(within(oidc).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    await user.click(within(oidc).getByRole('menuitem', { name: 'pages.settings.deleteUser' }));
    const confirm = await screen.findByRole('dialog', { name: 'pages.settings.deleteUserTitle' });
    await user.click(within(confirm).getByRole('button', { name: 'common.delete' }));
    await waitFor(() => expect(screen.queryByTestId('settings-user-sso-user')).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/auth/users/3'), expect.objectContaining({ method: 'DELETE' }));
  });

  test('limits accounts to some instances when several are configured', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig(true, [{ id: 'alpha', name: 'Customer A' }, { id: 'beta', name: 'Customer B' }]);
    const fetchMock = stubUsersFetch();

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);
    const viewer = await screen.findByTestId('settings-user-viewer');
    expect(within(viewer).getByTestId('settings-user-instances-viewer')).toHaveTextContent('pages.settings.userInstancesAll');
    // Administrators always see every instance.
    expect(screen.queryByTestId('settings-user-instances-admin')).not.toBeInTheDocument();

    await user.click(within(viewer).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    await user.click(within(viewer).getByRole('menuitem', { name: 'pages.settings.userInstanceAccess' }));
    const dialog = await screen.findByRole('dialog', { name: 'pages.settings.userInstanceAccessTitle' });
    const save = within(dialog).getByRole('button', { name: 'Save' });
    expect(within(dialog).getByLabelText('Customer A')).toBeDisabled();

    await user.click(within(dialog).getByLabelText('pages.settings.userInstancesAll'));
    await user.click(within(dialog).getByLabelText('Customer A'));
    await user.click(within(dialog).getByLabelText('Customer B'));
    // An account needs at least one instance.
    expect(save).toBeDisabled();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('pages.settings.userInstanceScopeRequired');

    await user.click(within(dialog).getByLabelText('Customer B'));
    await user.click(save);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/users/2'),
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ instanceScope: ['beta'] }) }),
    ));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'pages.settings.addUser' }));
    const create = await screen.findByRole('dialog', { name: 'pages.settings.addUser' });
    await user.type(within(create).getByLabelText('pages.login.username'), 'customer-a');
    await user.type(within(create).getByLabelText('pages.settings.initialPassword'), 'Initial123');
    await user.click(within(create).getByLabelText('pages.settings.userInstancesAll'));
    await user.click(within(create).getByLabelText('Customer B'));
    await user.click(within(create).getByRole('button', { name: 'pages.settings.createUser' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/users'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ username: 'customer-a', password: 'Initial123', role: 'read-only', requirePasswordChange: true, instanceScope: ['alpha'] }),
      }),
    ));
  });

  test('offers no instance access with a single instance', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig(true, [{ id: 'default', name: 'Default' }]);
    stubUsersFetch();

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);
    const viewer = await screen.findByTestId('settings-user-viewer');
    expect(screen.queryByTestId('settings-user-instances-viewer')).not.toBeInTheDocument();
    await user.click(within(viewer).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    expect(within(viewer).queryByRole('menuitem', { name: 'pages.settings.userInstanceAccess' })).not.toBeInTheDocument();
  });

  test('keeps instance access for a limited account when only one instance remains', async () => {
    const user = userEvent.setup();
    useAuthMock.mockReturnValue(adminAuth);
    mockAdminConfig(true, [{ id: 'default', name: 'Default' }]);
    // Its only instance was removed from the configuration, so it can open nothing.
    const fetchMock = stubUsersFetch(users.map((account) => account.id === 2 ? { ...account, instanceScope: [] } : account));

    render(<SettingsRouter tab="users"><Settings /></SettingsRouter>);
    const viewer = await screen.findByTestId('settings-user-viewer');
    expect(within(viewer).getByTestId('settings-user-instances-viewer')).toHaveTextContent('pages.settings.userInstancesNone');

    await user.click(within(viewer).getByRole('button', { name: 'pages.settings.userActionsFor' }));
    await user.click(within(viewer).getByRole('menuitem', { name: 'pages.settings.userInstanceAccess' }));
    const dialog = await screen.findByRole('dialog', { name: 'pages.settings.userInstanceAccessTitle' });
    await user.click(within(dialog).getByLabelText('Default'));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/users/2'),
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ instanceScope: ['default'] }) }),
    ));
  });
});
