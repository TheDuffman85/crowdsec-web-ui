import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TelegramSettings } from '../TelegramSettings';
import { TelegramLinkSettings } from '../TelegramLinkSettings';
import { TelegramChatConnect } from '../TelegramChatConnect';
import { defaultChannelConfig, validateNotificationChannelConfig } from '../../lib/notification-config';

vi.mock('../../lib/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key }),
}));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,x' } }));

const SETTINGS = {
  settings: { enabled: true, actions: { view: false, deleteDecisions: false, addDecisions: false, deleteAlerts: false }, localExpiryDays: 90, ssoExpiryDays: 90, webUiUrl: 'https://ui.example.com' },
  managed: {}, tokenConfigured: false, botUsername: null, problem: null, authEnabled: true,
};
const UNLINKED = { available: true, botUsername: 'bot', link: null, limitDays: 90, signIn: 'local', changesAvailable: true, reauth: 'none', totpEnabled: false };
const ACCOUNT = { id: '11', name: 'Alice', username: 'alice' };
const LINKED = {
  ...UNLINKED,
  link: { account: ACCOUNT, linkedAt: '2026-11-02T10:00:00.000Z', signIn: 'local', allowChanges: false, maxDays: null, expiresAt: '2027-02-02T10:00:00.000Z', expired: false, valid: true },
};

type Body = Record<string, unknown>;
type Handler = (method: string, path: string, body: Body) => Response | object;
function stubFetch(handler: Handler) {
  const requests: Array<{ method: string; path: string; body: Body }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = { method: init?.method ?? 'GET', path: String(input).replace(/^.*\/api\/telegram/, ''), body: init?.body ? JSON.parse(String(init.body)) : {} };
    requests.push(request);
    const result = handler(request.method, request.path, request.body);
    return result instanceof Response ? result : Response.json(result);
  }));
  return requests;
}

// Opens the card, which is collapsed otherwise.
beforeEach(() => { window.location.hash = '#telegram'; });
afterEach(() => {
  window.location.hash = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const classes = { inputClass: '', labelClass: '' };
const mainSwitch = () => screen.findByRole('switch', { name: 'pages.settings.telegram.title' });
const action = (name: string) => screen.getByRole('switch', { name: `pages.settings.telegram.action.${name}` });

describe('Telegram settings', () => {
  const renderSettings = (showToast = vi.fn()) => {
    render(<TelegramSettings {...classes} renderManagedLock={(source) => source ? <span>locked</span> : null} showToast={showToast} />);
    return showToast;
  };

  test('starts with every action off and needs viewing for the others', async () => {
    const user = userEvent.setup();
    const requests = stubFetch((method, _path, body) => method === 'PUT' ? { ...SETTINGS, settings: { ...SETTINGS.settings, actions: body.actions }, tokenConfigured: true, botUsername: 'my_bot' } : SETTINGS);
    const showToast = renderSettings();
    // Without a bot there is nothing to turn on, but everything to enter is shown.
    const main = await mainSwitch();
    expect(main).toHaveAttribute('aria-checked', 'false');
    expect(main).toBeDisabled();
    expect(screen.getByText('pages.settings.telegram.notSetUp')).toBeInTheDocument();
    expect(screen.getByText('pages.settings.telegram.actions')).toBeInTheDocument();
    for (const name of ['view', 'deleteDecisions', 'addDecisions', 'deleteAlerts']) expect(action(name)).toHaveAttribute('aria-checked', 'false');
    expect(action('view')).toBeEnabled();
    expect(action('addDecisions')).toBeDisabled();

    await user.click(action('view'));
    await user.click(action('addDecisions'));
    await user.type(screen.getByLabelText('pages.settings.telegram.token'), '123:abc');
    await user.selectOptions(screen.getByLabelText('pages.settings.telegram.expiryLocal'), 'never');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('pages.settings.settingsSaved', 'success'));
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { botToken: '123:abc', localExpiryDays: null, actions: { view: true, addDecisions: true } } });
    // What nobody touched here stays out, so it cannot undo another administrator's change.
    expect(Object.keys(requests.at(-1)!.body).sort()).toEqual(['actions', 'botToken', 'localExpiryDays']);
    expect(Object.keys(requests.at(-1)!.body.actions as object)).toEqual(['view', 'addDecisions']);
    // The saved token does not come back.
    expect(screen.getByLabelText('pages.settings.telegram.token')).toHaveValue('');
    expect(main).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText('pages.settings.telegram.notSetUp')).not.toBeInTheDocument();
  });

  test('turns off and on without losing what is being edited', async () => {
    const user = userEvent.setup();
    let saved = { ...SETTINGS, tokenConfigured: true, botUsername: 'my_bot' };
    const requests = stubFetch((_method, _path, body) => {
      saved = { ...saved, settings: { ...saved.settings, ...body } };
      return saved;
    });
    renderSettings();
    const main = await mainSwitch();
    expect(main).toHaveAttribute('aria-checked', 'true');
    const url = screen.getByLabelText('pages.settings.telegram.webUiUrl');
    await user.type(url, '/ui');
    await user.click(main);
    expect(await screen.findByText('pages.settings.telegram.off')).toBeInTheDocument();
    expect(main).toHaveAttribute('aria-checked', 'false');
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { enabled: false } });
    expect(url).toHaveValue('https://ui.example.com/ui');

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(requests.at(-1)?.body).toEqual({ webUiUrl: 'https://ui.example.com/ui' }));
    await user.click(main);
    await waitFor(() => expect(main).toHaveAttribute('aria-checked', 'true'));
    expect(screen.queryByText('pages.settings.telegram.off')).not.toBeInTheDocument();
  });

  test('locks settings from the config and leaves them out when saving', async () => {
    const user = userEvent.setup();
    const managed = Object.fromEntries(['botToken', 'webUiUrl', 'view', 'localExpiryDays', 'ssoExpiryDays'].map((key) => [key, { path: key }]));
    const requests = stubFetch(() => ({ ...SETTINGS, managed, tokenConfigured: true, problem: 'conflict' }));
    renderSettings();
    expect(await screen.findByText('pages.settings.telegram.problem.conflict')).toBeInTheDocument();
    // Once in the notice and once in the header, where it can be seen while the card is collapsed.
    expect(screen.getAllByText('pages.settings.telegram.problemTitle')).toHaveLength(2);
    expect(screen.getAllByText('locked')).toHaveLength(5);
    expect(screen.getByLabelText('pages.settings.telegram.token')).toBeDisabled();
    expect(action('view')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: {} }));
    expect(requests.at(-1)!.body).toEqual({});
  });

  test('offers no actions without dashboard authentication, and shows why saving failed', async () => {
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubFetch((method) => method === 'PUT' ? Response.json({ error: 'Telegram rejected this token.' }, { status: 400 }) : { ...SETTINGS, tokenConfigured: true, authEnabled: false });
    const showToast = renderSettings();
    expect(await screen.findByText('pages.settings.telegram.authRequired')).toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toEqual([await mainSwitch()]);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Telegram rejected this token.', 'danger'));
  });
});

describe('Telegram connection of the user', () => {
  const renderLink = (showToast = vi.fn()) => {
    render(<TelegramLinkSettings {...classes} showToast={showToast} />);
    return showToast;
  };

  test('stays hidden while bot actions are off', async () => {
    const requests = stubFetch(() => ({ ...UNLINKED, available: false }));
    renderLink();
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(screen.queryByText('pages.settings.telegram.title')).not.toBeInTheDocument();
  });

  test('shows the Telegram account before connecting it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let pressedStart = false;
    const requests = stubFetch((method, path) => {
      if (path === '/link/start') return { id: 'a1', url: 'https://t.me/bot?start=code', expiresAt: '' };
      if (path === '/link/attempts/a1/confirm') return LINKED;
      if (path === '/link/attempts/a1') return pressedStart ? { status: 'confirm', account: ACCOUNT } : { status: 'waiting' };
      return UNLINKED;
    });
    const showToast = renderLink();
    fireEvent.click(await screen.findByRole('button', { name: 'pages.settings.telegramLink.connect' }));
    expect(await screen.findByRole('link', { name: 'pages.settings.telegramLink.open' })).toHaveAttribute('href', 'https://t.me/bot?start=code');
    pressedStart = true;
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await screen.findByText('Alice (@alice)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'pages.settings.telegramLink.confirm' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('pages.settings.telegramLink.connected', 'success'));
    expect(requests.at(-1)).toEqual({ method: 'POST', path: '/link/attempts/a1/confirm', body: { accountId: '11' } });
    expect(await screen.findByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  test('asks for the password when the server wants it', async () => {
    const user = userEvent.setup();
    const requests = stubFetch((method, _path, body) => {
      if (method !== 'PATCH') return { ...LINKED, reauth: 'password' };
      if (!body.password) return Response.json({ error: 'Current password required' }, { status: 400 });
      if (body.password !== 'right') return Response.json({ error: 'Current password is incorrect' }, { status: 401 });
      return { ...LINKED, link: { ...LINKED.link, allowChanges: true } };
    });
    const showToast = renderLink();
    await user.click(await screen.findByRole('switch'));
    const password = await screen.findByLabelText('pages.settings.currentPassword');
    await user.type(password, 'wrong');
    await user.click(screen.getByRole('button', { name: 'pages.settings.telegramLink.continue' }));
    expect(await screen.findByText('Current password is incorrect')).toBeInTheDocument();
    await user.clear(password);
    await user.type(password, 'right');
    await user.click(screen.getByRole('button', { name: 'pages.settings.telegramLink.continue' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('pages.settings.settingsSaved', 'success'));
    expect(requests.at(-1)?.body).toMatchObject({ allowChanges: true, password: 'right' });
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  test('names the sign-in the connection needs when the user is signed in with the other one', async () => {
    stubFetch(() => ({ ...LINKED, signIn: 'sso' }));
    renderLink();
    expect(await screen.findByText('pages.settings.telegramLink.madeWithLocal')).toBeInTheDocument();
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'pages.settings.telegramLink.extend' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'pages.settings.telegramLink.disconnect' })).toBeEnabled();
  });

  test('does not call a connection active whose SSO sign-in no longer exists', async () => {
    stubFetch(() => ({ ...LINKED, link: { ...LINKED.link, signIn: 'sso', valid: false } }));
    renderLink();
    expect(await screen.findByText('pages.settings.telegramLink.notWorking')).toBeInTheDocument();
    expect(screen.getByText('pages.settings.telegramLink.signInGone')).toBeInTheDocument();
    expect(screen.queryByText('common.active')).not.toBeInTheDocument();
    expect(screen.queryByText('pages.settings.telegramLink.madeWithSso')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'pages.settings.telegramLink.extend' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'pages.settings.telegramLink.disconnect' })).toBeEnabled();
  });

  test('offers limits below the administrator\'s, and disconnects', async () => {
    const user = userEvent.setup();
    const requests = stubFetch((method) => method === 'DELETE' ? UNLINKED : LINKED);
    renderLink();
    const select = await screen.findByLabelText('pages.settings.telegramLink.limit');
    expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['90 days', '1 day', '7 days', '30 days']);
    await user.click(screen.getByRole('button', { name: 'pages.settings.telegramLink.disconnect' }));
    await user.click(screen.getAllByRole('button', { name: 'pages.settings.telegramLink.disconnect' }).at(-1)!);
    await waitFor(() => expect(requests.at(-1)?.method).toBe('DELETE'));
    expect(await screen.findByRole('button', { name: 'pages.settings.telegramLink.connect' })).toBeInTheDocument();
  });
});

describe('Telegram destinations', () => {
  test('fills in the chat, and stops listening when the form closes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const started = { id: 'c1', expiresAt: '', privateUrl: 'https://t.me/bot?start=x', groupUrl: 'https://t.me/bot?startgroup=x', command: '/connect@bot x' };
    let status: object = { status: 'waiting', problem: 'network' };
    const requests = stubFetch((method) => method === 'POST' ? started : status);
    const onConnected = vi.fn();
    const view = render(<TelegramChatConnect onConnected={onConnected} />);
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('/connect@bot x')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await screen.findByText('pages.settings.telegram.problem.network')).toBeInTheDocument();
    status = { status: 'connected', chat: { id: '-1001', title: 'Ops', topicId: '7' }, problem: null };
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith({ id: '-1001', title: 'Ops', topicId: '7' }));

    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(requests.filter((request) => request.method === 'POST')).toHaveLength(2));
    status = { status: 'waiting', problem: null };
    await screen.findByText('/connect@bot x');
    view.unmount();
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/chats/connect/c1' });
  });

  test.each([
    [{}, /chat ID is required/],
    [{ telegramChatId: 'my chat' }, /must be a number/],
    [{ telegramChatId: '-1001234567890', telegramTopicId: '-3' }, /topic ID/],
    [{ telegramChatId: '-1001234567890', telegramTopicId: '42' }, null],
    [{ telegramChatId: '@mychannel' }, null],
  ])('checks %o', (config, expected) => {
    const result = validateNotificationChannelConfig('telegram', { ...defaultChannelConfig('telegram'), ...config });
    if (expected) expect(result).toMatch(expected);
    else expect(result).toBeNull();
  });
});
