import { createDeferred, setRefreshSignalMock, toPaginatedDecisions } from './harness';
import { beforeEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Decisions } from '../../Decisions';
import * as api from '../../../lib/api';
import type { DecisionListItem, PaginatedResponse } from '../../../types';

const page = () => <MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>;
const table = () => within(screen.getByRole('table'));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

test('shows an error instead of the empty state when the first load fails, and loads on retry', async () => {
  vi.mocked(api.fetchDecisionsPaginated).mockRejectedValueOnce(new Error('offline'));
  render(page());

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load decisions.');
  expect(screen.queryByText('No decisions found')).not.toBeInTheDocument();
  expect(screen.queryByText('Showing 0 of 0 decisions')).not.toBeInTheDocument();

  const retried = createDeferred<PaginatedResponse<DecisionListItem>>();
  vi.mocked(api.fetchDecisionsPaginated).mockReturnValueOnce(retried.promise);
  await userEvent.click(table().getByRole('button', { name: 'Retry' }));
  expect(table().getByText('Loading decisions...')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  retried.resolve(toPaginatedDecisions([]));
  expect(await screen.findByText('No decisions found')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('shows the error when the configuration cannot be loaded', async () => {
  vi.mocked(api.fetchConfig).mockRejectedValueOnce(new Error('offline'));
  render(page());

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load decisions.');
  await userEvent.click(table().getByRole('button', { name: 'Retry' }));
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();
});

test('keeps the loaded rows when a refresh fails', async () => {
  const { rerender } = render(page());
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();

  vi.mocked(api.fetchDecisionsPaginated).mockRejectedValueOnce(new Error('offline'));
  setRefreshSignalMock(1);
  rerender(page());
  await waitFor(() => expect(console.error).toHaveBeenCalled());

  expect(table().getByText('1.2.3.4')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('loads on retry while an overtaken first request is still pending', async () => {
  const first = createDeferred<PaginatedResponse<DecisionListItem>>();
  vi.mocked(api.fetchDecisionsPaginated).mockReturnValueOnce(first.promise);
  const { rerender } = render(page());
  await waitFor(() => expect(api.fetchDecisionsPaginated).toHaveBeenCalled());

  vi.mocked(api.fetchDecisionsPaginated).mockRejectedValueOnce(new Error('offline'));
  setRefreshSignalMock(1);
  rerender(page());
  await userEvent.click(await table().findByRole('button', { name: 'Retry' }));
  expect(await table().findByText('1.2.3.4')).toBeInTheDocument();
});
