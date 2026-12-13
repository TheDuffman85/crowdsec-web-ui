import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { NoInstanceAccess } from '../NoInstanceAccess';

const { logoutMock, useAuthMock } = vi.hoisted(() => ({
  logoutMock: vi.fn(async () => {}),
  useAuthMock: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: useAuthMock,
}));

afterEach(() => {
  cleanup();
  logoutMock.mockClear();
});

test('tells an account without instances to ask an administrator and lets it sign out', async () => {
  const user = userEvent.setup();
  useAuthMock.mockReturnValue({ user: { userId: 2, username: 'customer-b', role: 'read-only' }, logout: logoutMock });

  render(<NoInstanceAccess />);

  expect(screen.getByText('No instance available')).toBeInTheDocument();
  expect(screen.getByText(/Signed in as customer-b\. No CrowdSec instance is assigned to this account\./)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(logoutMock).toHaveBeenCalledTimes(1);
});
