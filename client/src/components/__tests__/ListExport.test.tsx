import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { ToastContext } from '../../contexts/toast-context';
import { fetchAlertsPaginated, fetchDecisionsPaginated } from '../../lib/api';
import { ListExport } from '../ListExport';

vi.mock('../../lib/api', () => ({ fetchAlertsPaginated: vi.fn(), fetchDecisionsPaginated: vi.fn() }));

const pageOf = (total: number) => ({ data: [], pagination: { page: 1, page_size: 10, total, total_pages: 1, unfiltered_total: total }, selectable_ids: [] });

function renderExport(props: Partial<ComponentProps<typeof ListExport>> = {}) {
  const addToast = vi.fn();
  render(
    <ToastContext.Provider value={{ toasts: [], addToast, removeToast: vi.fn() }}>
      <ListExport page="decisions" filters={{ instance: 'all' }} visibleColumns={['time', 'source']} instanceNames={[]} disabled={false} {...props} />
    </ToastContext.Provider>,
  );
  return { addToast };
}

function stubDownload(status = 200) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status }));
  vi.stubGlobal('fetch', fetchMock);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const url = () => new URL((click.mock.contexts[0] as HTMLAnchorElement).href);
  return { fetchMock, click, url };
}

beforeEach(() => {
  vi.mocked(fetchAlertsPaginated).mockReset().mockResolvedValue(pageOf(3));
  vi.mocked(fetchDecisionsPaginated).mockReset().mockImplementation(async (_page, _size, filters) => pageOf(filters?.include_expired ? 9 : 2));
});

describe('ListExport', () => {
  test('downloads the filtered decisions with the fields of the visible columns', async () => {
    const user = userEvent.setup();
    const { url, fetchMock } = stubDownload();
    const { addToast } = renderExport({ filters: { instance: 'all', q: 'country:DE', tz_offset: '-60' } });

    await user.click(screen.getByRole('button', { name: 'Export' }));
    expect(screen.getByRole('radio', { name: 'CSV' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Time' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Scenario' })).not.toBeChecked();
    expect(screen.getByText('country:DE')).toBeInTheDocument();
    expect(await screen.findByText('Matching rows: 2')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Scenario' }));
    await user.click(screen.getByRole('checkbox', { name: 'Include expired decisions' }));
    expect(await screen.findByText('Matching rows: 9')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Include duplicate decisions' }));
    await user.click(screen.getByRole('button', { name: 'Download' }));

    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('The export has started'), 'success'));
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), { method: 'HEAD' });
    expect(url().pathname).toBe('/api/decisions/export');
    expect(Object.fromEntries(url().searchParams)).toEqual({
      instance: 'all', q: 'country:DE', tz_offset: '-60', include_expired: 'true', hide_duplicates: 'false',
      format: 'csv', fields: 'created_at,scenario,source',
    });
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
  });

  test('shows and exports the active expiry window without offering expired decisions', async () => {
    const user = userEvent.setup();
    const { url, click } = stubDownload();
    renderExport({ filters: { expires_within: '1h' } });
    await user.click(screen.getByRole('button', { name: 'Export' }));
    expect(screen.getByText('Expires within')).toBeInTheDocument();
    expect(screen.getByText('1h')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Include expired decisions' })).not.toBeInTheDocument();
    expect(fetchDecisionsPaginated).toHaveBeenCalledWith(1, 10, { expires_within: '1h' });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(url().searchParams.get('expires_within')).toBe('1h');
  });

  test('starts with the expired and duplicate setting of the page and can turn it off', async () => {
    const user = userEvent.setup();
    const { url, click } = stubDownload();
    renderExport({ filters: { include_expired: 'true', hide_duplicates: 'false' } });
    await user.click(screen.getByRole('button', { name: 'Export' }));
    expect(screen.getByRole('checkbox', { name: 'Include duplicate decisions' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Include expired decisions' }));
    await user.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(url().searchParams.has('include_expired')).toBe(false);
    expect(url().searchParams.get('hide_duplicates')).toBe('false');
  });

  test('offers nested data for JSON only', async () => {
    const user = userEvent.setup();
    const { url, click } = stubDownload();
    renderExport({ page: 'alerts', visibleColumns: ['id'], groupedView: true });
    await user.click(screen.getByRole('button', { name: 'Export' }));
    expect(screen.getByText('Sessions are exported as individual alerts.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Include expired decisions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Events' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'JSON' }));
    await user.click(screen.getByRole('checkbox', { name: 'Events' }));
    await user.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(url().pathname).toBe('/api/alerts/export');
    expect(url().searchParams.get('format')).toBe('json');
    expect(url().searchParams.get('fields')).toBe('id,events');
  });

  test('needs a field and at least one matching row', async () => {
    const user = userEvent.setup();
    renderExport();
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await user.click(screen.getByRole('button', { name: 'Select none' }));
    expect(screen.getByText('Select at least one field.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();

    vi.mocked(fetchDecisionsPaginated).mockResolvedValue(pageOf(0));
    await user.click(screen.getByRole('checkbox', { name: 'Include expired decisions' }));
    expect(await screen.findByText('Matching rows: 0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
  });

  test('shows an error and keeps the dialog open when the server refuses', async () => {
    const user = userEvent.setup();
    const { click } = stubDownload(400);
    vi.mocked(fetchDecisionsPaginated).mockRejectedValue(new Error('offline'));
    const { addToast } = renderExport();
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await user.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith('The export could not be started.', 'danger'));
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
  });

  test('lists the filters of the page', async () => {
    const user = userEvent.setup();
    renderExport({
      filters: { instance: 'b', alert_id: '4,5', simulation: 'live', dateStart: '2026-03-01T10', dateEnd: '2026-03-02' },
      instanceNames: [{ id: 'b', name: 'Branch' }],
    });
    await user.click(screen.getByRole('button', { name: 'Export' }));
    for (const value of ['Branch', '#4, #5', 'Live', '2026-03-01 10', '2026-03-02']) expect(screen.getByText(value)).toBeInTheDocument();
    // The decisions of an alert always include their duplicates.
    expect(screen.queryByRole('checkbox', { name: 'Include duplicate decisions' })).not.toBeInTheDocument();
  });
});
