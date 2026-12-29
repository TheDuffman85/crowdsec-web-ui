import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CtiSettings } from '../CtiSettings';

// Opens the card, which is collapsed otherwise.
beforeEach(() => { window.location.hash = '#cti'; });
afterEach(() => {
  window.location.hash = '';
  vi.unstubAllGlobals();
});

function setup(managed = false) {
  const calls: unknown[] = [];
  let configured = managed;
  let enabled = true;
  let cacheMinutes = 60;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.apiKey === 'invalid') return Response.json({ error: 'Invalid CTI API key' }, { status: 400 });
      if ('apiKey' in body) configured = Boolean(body.apiKey);
      enabled = body.enabled ?? enabled;
      cacheMinutes = body.cacheMinutes ?? cacheMinutes;
    }
    return Response.json({
      settings: { enabled, cacheMinutes }, managed: managed ? { apiKey: { path: 'cti.apiKey' } } : {},
      keyConfigured: configured, plan: configured ? 'COMMUNITY' : null,
    });
  }));
  const showToast = vi.fn();
  render(<CtiSettings inputClass="" labelClass="" renderManagedLock={source => source?.path} showToast={showToast} />);
  return { calls, showToast, user: userEvent.setup() };
}

test('replaces, pauses and removes the shared key without returning a saved one to the input', async () => {
  const { calls, showToast, user } = setup();
  const toggle = await screen.findByRole('switch', { name: 'CrowdSec CTI' });
  expect(toggle).toBeDisabled();
  const key = screen.getByLabelText('CTI API key');
  expect(key).toHaveAttribute('type', 'password');
  const save = screen.getByRole('button', { name: 'Save' });
  await user.type(key, 'invalid');
  await user.click(save);
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('Invalid CTI API key', 'danger'));
  await user.clear(key);
  await user.type(key, 'test-key');
  await user.click(save);
  expect(await screen.findByText('Plan: COMMUNITY')).toBeInTheDocument();
  expect(key).toHaveValue('');
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(screen.getByText(/The settings are kept/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Remove' }));
  expect(toggle).toBeDisabled();
  expect(calls).toEqual([{ apiKey: 'invalid' }, { apiKey: 'test-key' }, { enabled: false }, { apiKey: '' }]);
});

test('allows pausing a managed key but locks it', async () => {
  const { user, calls } = setup(true);
  expect(await screen.findByText('cti.apiKey')).toBeInTheDocument();
  expect(screen.getByLabelText('CTI API key')).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('switch', { name: 'CrowdSec CTI' }));
  expect(calls).toEqual([{ enabled: false }]);
});

test('changes how long results are reused, within the allowed range', async () => {
  const { user, calls } = setup(true);
  const cache = await screen.findByLabelText('Reuse results for (minutes)');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(cache).toHaveValue(60);
  expect(save).toBeDisabled();
  for (const value of ['0', '10081', '1.5']) {
    await user.clear(cache);
    expect(save).toBeDisabled();
    await user.type(cache, value);
    expect(save).toBeDisabled();
  }
  await user.clear(cache);
  await user.type(cache, '240');
  await user.click(save);
  await waitFor(() => expect(save).toBeDisabled());
  expect(cache).toHaveValue(240);
  expect(calls).toEqual([{ cacheMinutes: 240 }]);
});

test('saves the key and the time together, and keeps both when the key is refused', async () => {
  const { user, calls, showToast } = setup();
  const key = await screen.findByLabelText('CTI API key');
  const cache = screen.getByLabelText('Reuse results for (minutes)');
  const save = screen.getByRole('button', { name: 'Save' });
  await user.type(key, 'invalid');
  await user.clear(cache);
  expect(save).toBeDisabled();
  await user.type(cache, '240');
  await user.click(save);
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('Invalid CTI API key', 'danger'));
  expect(key).toHaveValue('invalid');
  expect(cache).toHaveValue(240);
  await user.clear(key);
  await user.type(key, 'test-key');
  await user.click(save);
  expect(await screen.findByText('Plan: COMMUNITY')).toBeInTheDocument();
  expect(calls).toEqual([{ apiKey: 'invalid', cacheMinutes: 240 }, { apiKey: 'test-key', cacheMinutes: 240 }]);
});
