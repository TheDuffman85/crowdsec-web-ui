import { afterEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntegrationCard } from '../IntegrationCard';

afterEach(() => { window.location.hash = ''; });

function setup() {
  const onToggle = vi.fn();
  render(
    <IntegrationCard id="demo" title="Demo" description="About it" badge={<span>Connected</span>} isConfigured enabled
      disabled={false} onToggle={onToggle} offNotice="Off" setUpNotice="Not set up">
      <input aria-label="Token" />
    </IntegrationCard>,
  );
  return { onToggle, user: userEvent.setup(), header: screen.getByRole('button', { name: 'Demo' }) };
}

test('starts collapsed with its state and switch in view', async () => {
  const { onToggle, user, header } = setup();
  expect(header).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByLabelText('Token')).not.toBeVisible();
  expect(screen.getByText('Connected')).toBeVisible();
  await user.click(screen.getByRole('switch', { name: 'Demo' }));
  expect(onToggle).toHaveBeenCalledWith(false);
  expect(header).toHaveAttribute('aria-expanded', 'false');
});

test('keeps what is being edited when it is collapsed and opened again', async () => {
  const { user, header } = setup();
  await user.click(header);
  expect(header).toHaveAttribute('aria-expanded', 'true');
  await user.type(screen.getByLabelText('Token'), 'draft');
  await user.click(header);
  expect(screen.getByLabelText('Token')).not.toBeVisible();
  await user.click(header);
  expect(screen.getByLabelText('Token')).toBeVisible();
  expect(screen.getByLabelText('Token')).toHaveValue('draft');
});

test('starts open when the address names it', () => {
  window.location.hash = '#demo';
  expect(setup().header).toHaveAttribute('aria-expanded', 'true');
});

test('opens when the address names it later, and can still be collapsed', async () => {
  const { user, header } = setup();
  window.location.hash = '#other';
  window.location.hash = '#demo';
  await waitFor(() => expect(header).toHaveAttribute('aria-expanded', 'true'));
  await user.click(header);
  expect(header).toHaveAttribute('aria-expanded', 'false');
});
