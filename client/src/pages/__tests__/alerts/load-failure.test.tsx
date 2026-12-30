import { createDeferred, setRefreshSignalMock, toPaginatedAlerts } from './harness';
import { beforeEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Alerts } from '../../Alerts';
import * as api from '../../../lib/api';
import type { SlimAlert, PaginatedResponse } from '../../../types';

const page = () => <MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>;
const table = () => within(screen.getByRole('table'));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

test('shows an error instead of the empty state when the first load fails, and loads on retry', async () => {
  vi.mocked(api.fetchAlertsPaginated).mockRejectedValueOnce(new Error('offline'));
  render(page());

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load alerts.');
  expect(screen.queryByText('No alerts found')).not.toBeInTheDocument();
  expect(screen.queryByText('Showing 0 of 0 alerts')).not.toBeInTheDocument();

  const retried = createDeferred<PaginatedResponse<SlimAlert>>();
  vi.mocked(api.fetchAlertsPaginated).mockReturnValueOnce(retried.promise);
  await userEvent.click(table().getByRole('button', { name: 'Retry' }));
  expect(table().getByText('Loading alerts...')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  retried.resolve(toPaginatedAlerts([]));
  expect(await screen.findByText('No alerts found')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('shows the error when the configuration cannot be loaded', async () => {
  vi.mocked(api.fetchConfig).mockRejectedValueOnce(new Error('offline'));
  render(page());

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load alerts.');
  await userEvent.click(table().getByRole('button', { name: 'Retry' }));
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();
});

test('keeps the loaded rows when a refresh fails', async () => {
  const { rerender } = render(page());
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();

  vi.mocked(api.fetchAlertsPaginated).mockRejectedValueOnce(new Error('offline'));
  setRefreshSignalMock(1);
  rerender(page());
  await waitFor(() => expect(console.error).toHaveBeenCalled());

  expect(table().getByText('1.2.3.4')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('shows the error when the first load after switching to the grouped view fails', async () => {
  render(page());
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();

  vi.mocked(api.fetchAlertSessionsPaginated).mockRejectedValueOnce(new Error('offline'));
  await userEvent.click(screen.getByRole('button', { name: 'Grouped by IP' }));

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load alerts.');
  expect(screen.queryByText('No alerts found')).not.toBeInTheDocument();
  await userEvent.click(table().getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No alerts found')).toBeInTheDocument();
});

test('loads on retry while an overtaken first request is still pending', async () => {
  const first = createDeferred<PaginatedResponse<SlimAlert>>();
  vi.mocked(api.fetchAlertsPaginated).mockReturnValueOnce(first.promise);
  const { rerender } = render(page());
  await waitFor(() => expect(api.fetchAlertsPaginated).toHaveBeenCalled());

  vi.mocked(api.fetchAlertsPaginated).mockRejectedValueOnce(new Error('offline'));
  setRefreshSignalMock(1);
  rerender(page());
  await userEvent.click(await table().findByRole('button', { name: 'Retry' }));
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();
});
