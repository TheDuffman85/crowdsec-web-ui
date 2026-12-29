import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MqttSettings } from '../MqttSettings';
import { DEFAULT_MQTT_CONNECTION, DEFAULT_MQTT_PUBLISHING, type MqttSettingsResponse, type UpdateMqttSettingsRequest } from '../../../../shared/mqtt';

vi.mock('../../lib/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key }),
}));

const EMPTY: MqttSettingsResponse = {
  enabled: true, connection: null, publishing: DEFAULT_MQTT_PUBLISHING, homeAssistant: { enabled: false, name: 'CrowdSec', discoveryPrefix: 'homeassistant' }, status: 'idle', error: null,
};
const CONNECTION = { ...DEFAULT_MQTT_CONNECTION, url: 'mqtt://broker', username: 'ops' };
const SAVED: MqttSettingsResponse = { ...EMPTY, connection: { ...CONNECTION, passwordStored: true } };
const PUBLISHING: MqttSettingsResponse = { ...SAVED, publishing: { ...DEFAULT_MQTT_PUBLISHING, enabled: true }, status: 'connected' };

function setUp(initial: MqttSettingsResponse, handler: (method: string, path: string, body: UpdateMqttSettingsRequest) => object | Response = () => ({}), instances = [{ id: 'a', name: 'Alpha' }]) {
  const requests: Array<{ method: string; path: string; body: UpdateMqttSettingsRequest }> = [];
  let current = initial;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const [method, path, body] = [init?.method ?? 'GET', String(input).replace(/^.*\/api\/mqtt/, ''), init?.body ? JSON.parse(String(init.body)) : undefined];
    if (method === 'GET') return Response.json(current);
    requests.push({ method, path, body });
    const result = handler(method, path, body);
    return result instanceof Response ? result : Response.json(result);
  }));
  const showToast = vi.fn();
  render(<MqttSettings instances={instances} inputClass="" labelClass="" showToast={showToast} />);
  return { requests, showToast, user: userEvent.setup(), respondWith: (next: MqttSettingsResponse) => { current = next; } };
}

// Opens the card, which is collapsed otherwise.
beforeEach(() => { window.location.hash = '#mqtt'; });
afterEach(() => {
  window.location.hash = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const key = (name: string) => `pages.settings.mqtt.${name}`;
const mainSwitch = () => screen.findByRole('switch', { name: key('title') });
const save = () => screen.getByRole('button', { name: 'common.save' });

describe('MQTT settings', () => {
  test('sets up a broker, publishing and Home Assistant', async () => {
    const { requests, showToast, user } = setUp(EMPTY, (_method, _path, body) => ({
      ...PUBLISHING, publishing: body.publishing, homeAssistant: body.homeAssistant, status: 'disconnected',
    }));
    // Without a broker there is nothing to turn on, but everything to enter is shown.
    expect(await mainSwitch()).toHaveAttribute('aria-checked', 'false');
    expect(await mainSwitch()).toBeDisabled();
    expect(screen.getByText(key('notSetUp'))).toBeInTheDocument();
    expect(screen.queryByText(key('off'))).not.toBeInTheDocument();
    const url = await screen.findByLabelText(key('brokerUrl'));
    expect(save()).toBeDisabled();
    expect(screen.queryByRole('button', { name: key('remove') })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: key('homeAssistant') })).toBeDisabled();

    await user.type(url, 'mqtt://broker');
    await user.type(screen.getByLabelText('pages.notifications.username'), 'ops');
    await user.type(screen.getByLabelText('pages.notifications.password'), 'secret');
    await user.click(screen.getByRole('switch', { name: key('publish') }));
    await user.click(screen.getByLabelText('pages.dashboard.topIps'));
    await user.click(screen.getByLabelText(key('decisions')));
    // With one instance there is nothing to choose.
    expect(screen.queryByText(key('instances'))).not.toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: key('homeAssistant') }));
    await user.clear(screen.getByLabelText(key('deviceName')));
    await user.type(screen.getByLabelText(key('deviceName')), 'Firewall');
    await user.click(save());

    await waitFor(() => expect(showToast).toHaveBeenCalledWith('pages.settings.settingsSaved', 'success'));
    expect(requests).toEqual([{ method: 'PUT', path: '/settings', body: {
      connection: { ...CONNECTION, password: 'secret' },
      publishing: { ...DEFAULT_MQTT_PUBLISHING, enabled: true, decisions: false, topLists: ['countries', 'scenarios', 'as', 'targets', 'machines'] },
      homeAssistant: { enabled: true, name: 'Firewall', discoveryPrefix: 'homeassistant' },
    } }]);
    expect(screen.getByText(key('disconnected'))).toBeInTheDocument();
    expect(screen.getByLabelText('pages.notifications.password')).toHaveValue('');
  });

  test('sends only what was changed, and no password that was not entered', async () => {
    const { requests, user } = setUp(PUBLISHING, () => PUBLISHING);
    expect(await screen.findByLabelText('pages.notifications.password')).toHaveAttribute('placeholder', key('passwordStored'));
    await user.click(screen.getByRole('button', { name: key('advanced') }));
    await user.selectOptions(screen.getByLabelText('QoS'), '0');
    await user.click(save());
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].body).toEqual({ connection: { ...CONNECTION, qos: 0 } });

    await user.clear(screen.getByLabelText('pages.notifications.username'));
    await user.click(save());
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].body.connection).toMatchObject({ username: '', password: '' });
  });

  test('turns Home Assistant off together with publishing', async () => {
    const homeAssistant = { ...EMPTY.homeAssistant, enabled: true };
    const { requests, user } = setUp({ ...PUBLISHING, homeAssistant }, () => SAVED);
    await user.click(await screen.findByRole('switch', { name: key('publish') }));
    expect(screen.getByRole('switch', { name: key('homeAssistant') })).toHaveAttribute('aria-checked', 'false');
    await user.click(save());
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].body).toMatchObject({ publishing: { enabled: false }, homeAssistant: { enabled: false } });
  });

  test('chooses instances', async () => {
    const { requests, user } = setUp(PUBLISHING, () => PUBLISHING, [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
    await user.click(await screen.findByLabelText('pages.settings.userInstancesAll'));
    await user.click(screen.getByLabelText('Alpha'));
    await user.click(screen.getByLabelText('Beta'));
    expect(save()).toBeDisabled();
    await user.click(screen.getByLabelText('Beta'));
    await user.click(screen.getByRole('switch', { name: key('perInstance') }));
    await user.click(save());
    await waitFor(() => expect(requests[0]?.body.publishing).toMatchObject({ instanceIds: ['b'], perInstance: true }));
  });

  test('tests the connection and shows why it fails', async () => {
    let result: object = { success: true };
    const { requests, showToast, user } = setUp(SAVED, () => result);
    const button = await screen.findByRole('button', { name: key('test') });
    await user.click(button);
    await waitFor(() => expect(showToast).toHaveBeenLastCalledWith(key('testOk'), 'success'));
    expect(requests).toEqual([{ method: 'POST', path: '/test', body: CONNECTION }]);
    result = { success: false, error: 'Not authorized' };
    await user.click(button);
    await waitFor(() => expect(showToast).toHaveBeenLastCalledWith(`${key('testFailed')} {"error":"Not authorized"}`, 'danger'));
  });

  test('keeps what was entered when saving fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { showToast, user } = setUp(SAVED, () => Response.json({ error: 'MQTT broker URL must use mqtt://' }, { status: 400 }));
    const url = await screen.findByLabelText(key('brokerUrl'));
    await user.type(url, 'x');
    await user.type(screen.getByLabelText('pages.notifications.password'), 'secret');
    await user.click(save());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('MQTT broker URL must use mqtt://', 'danger'));
    expect(url).toHaveValue('mqtt://brokerx');
  });

  test('asks for the password again when the broker changes', async () => {
    const { user } = setUp(SAVED);
    const url = await screen.findByLabelText(key('brokerUrl'));
    await user.type(url, 'x');
    expect(screen.getByText(key('passwordAgain'))).toBeInTheDocument();
    expect(save()).toBeDisabled();
    expect(screen.getByRole('button', { name: key('test') })).toBeDisabled();
    await user.type(screen.getByLabelText('pages.notifications.password'), 'secret');
    expect(save()).toBeEnabled();
  });

  test('lets a selection of removed instances be fixed or publishing be turned off', async () => {
    const stale = { ...PUBLISHING, publishing: { ...PUBLISHING.publishing, instanceIds: ['gone'] } };
    const { requests, user } = setUp(stale, () => SAVED);
    await screen.findByLabelText('pages.settings.userInstancesAll');
    expect(save()).toBeDisabled();
    await user.click(screen.getByRole('switch', { name: key('publish') }));
    expect(save()).toBeEnabled();
    await user.click(screen.getByRole('switch', { name: key('publish') }));
    await user.click(screen.getByLabelText('pages.settings.userInstancesAll'));
    await user.click(save());
    await waitFor(() => expect(requests[0]?.body.publishing).toMatchObject({ enabled: true, instanceIds: null }));
  });

  test('removes the broker after asking', async () => {
    const { requests, user } = setUp(PUBLISHING, () => EMPTY);
    await user.click(await screen.findByRole('button', { name: key('remove') }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(key('removeMessage'))).toBeInTheDocument();
    expect(requests).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'common.remove' }));
    await waitFor(() => expect(requests).toEqual([{ method: 'DELETE', path: '/settings', body: undefined }]));
    await waitFor(() => expect(screen.getByLabelText(key('brokerUrl'))).toHaveValue(''));
    expect(screen.getByText(key('notSetUp'))).toBeInTheDocument();
    expect(await mainSwitch()).toBeDisabled();
  });

  test('turns off and on without losing what is being edited', async () => {
    let next: MqttSettingsResponse | Response = { ...PUBLISHING, enabled: false, status: 'idle' };
    const { requests, showToast, user } = setUp(PUBLISHING, () => next);
    const url = await screen.findByLabelText(key('brokerUrl'));
    await user.type(url, ':1883');
    await user.click(await mainSwitch());
    expect(await screen.findByText(key('off'))).toBeInTheDocument();
    expect(requests).toEqual([{ method: 'PATCH', path: '/settings', body: { enabled: false } }]);
    expect(await mainSwitch()).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByText(key('connected'))).not.toBeInTheDocument();
    expect(url).toHaveValue('mqtt://broker:1883');

    vi.spyOn(console, 'error').mockImplementation(() => {});
    next = Response.json({ error: 'No access' }, { status: 403 });
    await user.click(await mainSwitch());
    await waitFor(() => expect(showToast).toHaveBeenLastCalledWith('No access', 'danger'));
    expect(await mainSwitch()).toHaveAttribute('aria-checked', 'false');

    next = PUBLISHING;
    await user.click(await mainSwitch());
    expect(await screen.findByText(key('connected'))).toBeInTheDocument();
    expect(screen.queryByText(key('off'))).not.toBeInTheDocument();
  });

  test('follows the status without losing what is being edited', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { user, respondWith } = setUp(PUBLISHING);
    expect(await screen.findByText(key('connected'))).toBeInTheDocument();
    await user.type(screen.getByLabelText(key('brokerUrl')), ':1883');
    respondWith({ ...PUBLISHING, status: 'disconnected', error: 'connect ECONNREFUSED' });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText('connect ECONNREFUSED')).toBeInTheDocument();
    expect(screen.getByLabelText(key('brokerUrl'))).toHaveValue('mqtt://broker:1883');
  });

  test('says when the settings cannot be loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
    render(<MqttSettings instances={[]} inputClass="" labelClass="" showToast={vi.fn()} />);
    expect(await screen.findByText(key('loadFailed'))).toBeInTheDocument();
  });
});
