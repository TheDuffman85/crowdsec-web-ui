import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiscordSettings } from '../DiscordSettings';

// Opens the card, which is collapsed otherwise.
beforeEach(() => { window.location.hash = '#discord'; });
afterEach(() => {
  window.location.hash = '';
  vi.unstubAllGlobals();
});

function setup(managed = false) {
  const calls: unknown[] = [];
  let configured = managed;
  let enabled = true;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.botToken === 'invalid') return Response.json({ error: 'Invalid bot token' }, { status: 400 });
      if ('botToken' in body) configured = Boolean(body.botToken);
      enabled = body.enabled ?? enabled;
    }
    return Response.json({
      settings: { enabled }, managed: managed ? { botToken: { path: 'discord.botToken' } } : {},
      tokenConfigured: configured, botUsername: configured ? 'ops' : null,
    });
  }));
  const showToast = vi.fn();
  render(<DiscordSettings inputClass="" labelClass="" renderManagedLock={source => source?.path} showToast={showToast} />);
  return { calls, showToast, user: userEvent.setup() };
}

test('replaces, pauses and removes the installation bot without returning a saved token to the input', async () => {
  const { calls, showToast, user } = setup();
  const toggle = await screen.findByRole('switch', { name: 'Discord' });
  expect(toggle).toBeDisabled();
  const token = screen.getByLabelText('Bot token');
  expect(token).toHaveAttribute('type', 'password');
  const save = screen.getByRole('button', { name: 'Save' });
  await user.type(token, 'invalid');
  await user.click(save);
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('Invalid bot token', 'danger'));
  await user.clear(token);
  await user.type(token, 'test-token');
  await user.click(save);
  expect(await screen.findByText('@ops')).toBeInTheDocument();
  expect(token).toHaveValue('');
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(screen.getByText(/The settings are kept/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Remove' }));
  expect(toggle).toBeDisabled();
  expect(calls).toEqual([{ botToken: 'invalid' }, { botToken: 'test-token' }, { enabled: false }, { botToken: '' }]);
});

test('allows pausing a managed bot but locks its token', async () => {
  const { user, calls } = setup(true);
  expect(await screen.findByText('discord.botToken')).toBeInTheDocument();
  expect(screen.getByLabelText('Bot token')).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('switch', { name: 'Discord' }));
  expect(calls).toEqual([{ enabled: false }]);
});
