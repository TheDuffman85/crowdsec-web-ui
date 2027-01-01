import { buildDashboardStatsResponse, fetchDashboardStatsMock } from './harness';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, test, vi } from 'vitest';
import { Dashboard } from '../../Dashboard';

function mountDashboard() {
  return render(<MemoryRouter><Dashboard /></MemoryRouter>);
}

function controls(name: string) {
  return within(screen.getByRole('group', { name }));
}

async function openSize(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(controls(name).getByRole('button', { name: 'Size' }));
  return within(screen.getByRole('dialog', { name: 'Size' }));
}

function expectDefaultLayout() {
  const grid = screen.getByText('Map').closest('.dashboard-grid')!;
  expect(grid).toHaveAttribute('data-columns', '5');
  expect(grid).not.toHaveAttribute('data-rows');
  expect(grid).toHaveAttribute('data-paired-charts');
  const tiles = Array.from(grid.querySelectorAll<HTMLElement>('.dashboard-tile'));
  expect(tiles.map(tile => tile.dataset.tile)).toEqual([
    'activity', 'map', 'countries', 'as', 'scenarios', 'ips', 'targets', 'machines',
  ]);
  expect(tiles.map(tile => tile.style.getPropertyValue('--span'))).toEqual(['2', '2', '1', '1', '1', '1', '1', '1']);
  for (const tile of tiles) {
    expect(tile).toHaveAttribute('data-entries', '10');
    expect(tile).not.toHaveAttribute('data-multiline');
  }
}

test('starts with two matched rows of cards on a five-column grid', async () => {
  const user = userEvent.setup();
  mountDashboard();
  await screen.findByText('Map');
  expectDefaultLayout();
  await user.click(screen.getByRole('button', { name: 'Edit Mode' }));
  expect(screen.getByLabelText('List entries')).toHaveValue('10');
  expect(screen.getByText('Global')).toHaveAttribute('aria-pressed', 'true');
  await openSize(user, 'Top Countries');
  expect(screen.getByLabelText('Column span')).toHaveDisplayValue('1/5 (20%)');
  expect(screen.getByLabelText('Height')).toHaveDisplayValue('10 list rows');
  expect(screen.getByRole('button', { name: 'Heights matched' })).toBeDisabled();
});

test('saves card order, dimensions and visibility, then restores defaults independently of filters', async () => {
  const user = userEvent.setup();
  const view = mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  await user.click(controls('Top IPs').getByTitle('Move earlier'));
  await user.click(controls('Top IPs').getByTitle('Move earlier'));
  await openSize(user, 'Top IPs');
  await user.selectOptions(screen.getByLabelText('Column span'), '3');
  await user.selectOptions(screen.getByLabelText('Height'), 'entries-5');
  await openSize(user, 'Top AS');
  await user.selectOptions(screen.getByLabelText('Row span'), '2');
  await user.click(screen.getByText('Filtered'));
  await user.click(controls('World Map').getByTitle('Hide'));
  await user.click(screen.getByText('Save'));
  view.unmount();

  mountDashboard();
  const ips = await screen.findByText('Top IPs');
  expect(ips.compareDocumentPosition(screen.getByText('Top AS')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText('Map')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Edit Mode' }));
  await openSize(user, 'Top IPs');
  expect(screen.getByLabelText('Column span')).toHaveValue('3');
  expect(screen.getByLabelText('Height')).toHaveValue('entries-5');
  await openSize(user, 'Top AS');
  expect(screen.getByLabelText('Row span')).toHaveValue('2');
  await user.selectOptions(screen.getByLabelText('Height'), 'entries-15');
  expect(screen.getByLabelText('Row span')).toHaveDisplayValue('Auto');
  await user.selectOptions(screen.getByLabelText('Row span'), '3');
  expect(screen.getByLabelText('Height')).toHaveValue('');
  await user.click(screen.getByText('Global'));
  await user.click(screen.getByText('Show World Map'));
  expect(screen.getByText('Map')).toBeVisible();
  await user.click(screen.getByText('Cancel'));
  expect(screen.queryByText('Map')).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Edit Mode' }));
  expect(screen.getByText('Filtered')).toHaveAttribute('aria-pressed', 'true');
  await openSize(user, 'Top AS');
  expect(screen.getByLabelText('Row span')).toHaveValue('2');
  await user.click(screen.getByRole('button', { name: 'Reset to default' }));
  await openSize(user, 'Top AS');
  expect(screen.getByLabelText('Row span')).toHaveDisplayValue('Auto');
  await user.click(screen.getByText('Save'));
  expect(screen.getByText('Map')).toBeVisible();
  expectDefaultLayout();
  expect(localStorage.getItem('dashboard_layout_v1')).toBeNull();
  expect(localStorage.getItem('dashboard_percentage_basis')).toBe('filtered');
});

test('fits the visible cards to the desktop and keeps the preset on reload', async () => {
  const user = userEvent.setup();
  localStorage.setItem('dashboard_layout_v1', '{"tiles":[null],"fit":true}');
  const view = mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  await user.click(controls('Activity History').getByTitle('Hide'));
  await user.click(screen.getByText('Fit to screen'));
  await user.click(screen.getByText('Save'));
  view.unmount();

  mountDashboard();
  expect((await screen.findByText('Top Machines')).closest('.dashboard-fit')).not.toBeNull();
  expect(screen.queryByText('Chart')).toBeNull();
});

test('drops a list before the chart and discards the change on cancel', async () => {
  const user = userEvent.setup();
  mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  const grip = controls('Top Targets').getByTitle('Top Targets');
  const chart = screen.getByText('Chart');
  const targets = screen.getByRole('group', { name: 'Top Targets' });
  fireEvent.dragStart(grip, { dataTransfer: { setData() {} } });
  fireEvent.dragOver(chart);
  fireEvent.drop(chart);
  expect(targets.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await user.click(screen.getByText('Cancel'));
  expect(chart.compareDocumentPosition(screen.getByText('Top Targets')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test('saves grid counts and spans, uses Auto on fit and restores five columns on reset', async () => {
  const user = userEvent.setup();
  const view = mountDashboard();
  const columns = () => screen.getByRole('combobox', { name: 'Columns' });
  const rows = () => screen.getByRole('combobox', { name: 'Rows' });
  const edit = async () => user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  await edit();
  expect(columns()).toHaveValue('5');
  expect(rows()).toHaveDisplayValue('Auto');
  await user.selectOptions(columns(), '');
  await user.selectOptions(rows(), '2');
  const grid = screen.getByRole('group', { name: 'Top IPs' }).closest('.dashboard-grid');
  expect(grid).toHaveAttribute('data-columns', '4');
  expect(columns()).toHaveDisplayValue('Auto');
  await user.selectOptions(columns(), '3');
  expect(grid).toHaveAttribute('data-columns', '3');
  await openSize(user, 'Top IPs');
  await user.selectOptions(screen.getByLabelText('Column span'), '2');
  await user.click(screen.getByText('Save'));
  expect(screen.queryByRole('combobox', { name: 'Columns' })).toBeNull();
  view.unmount();

  mountDashboard();
  await edit();
  expect(columns()).toHaveValue('3');
  expect(rows()).toHaveValue('2');
  await openSize(user, 'Top IPs');
  expect(screen.getByLabelText('Column span')).toHaveValue('2');
  await user.click(screen.getByText('Fit to screen'));
  expect(columns()).toHaveDisplayValue('Auto');
  expect(rows()).toHaveDisplayValue('Auto');
  await user.click(screen.getByText('Cancel'));
  await edit();
  expect(columns()).toHaveValue('3');
  expect(rows()).toHaveValue('2');
  await user.click(screen.getByRole('button', { name: 'Reset to default' }));
  expect(columns()).toHaveValue('5');
  expect(rows()).toHaveDisplayValue('Auto');
  expectDefaultLayout();
});

test('changes how many entries the top lists show without loading the statistics again', async () => {
  const user = userEvent.setup();
  fetchDashboardStatsMock.mockImplementation(async (filters?: Record<string, string>) => ({
    ...buildDashboardStatsResponse(filters),
    topTargets: Array.from({ length: 50 }, (_, index) => ({ label: `target-${index + 1}`, count: 50 - index })),
  }));
  const shown = () => screen.getAllByText(/^target-\d+$/).length;
  const entries = () => screen.getByRole('combobox', { name: 'List entries' });
  const edit = async () => user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  const view = mountDashboard();
  await edit();
  expect(entries()).toHaveDisplayValue('10');
  expect(shown()).toBe(10);
  const requests = fetchDashboardStatsMock.mock.calls.length;
  await user.selectOptions(entries(), '50');
  expect(shown()).toBe(50);
  await user.click(screen.getByText('Cancel'));
  expect(shown()).toBe(10);

  await edit();
  await user.selectOptions(entries(), '5');
  await user.click(screen.getByText('Fit to screen'));
  expect(entries()).toHaveDisplayValue('5');
  await user.click(screen.getByText('Save'));
  expect(shown()).toBe(5);
  expect(fetchDashboardStatsMock).toHaveBeenCalledTimes(requests);
  view.unmount();

  mountDashboard();
  await edit();
  expect(shown()).toBe(5);
  await user.click(screen.getByRole('button', { name: 'Reset to default' }));
  expect(shown()).toBe(10);
});

test('matches list heights on charts and maps without changing the list limit', async () => {
  const user = userEvent.setup();
  const view = mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  await user.selectOptions(screen.getByLabelText('List entries'), '20');
  for (const name of ['Activity History', 'World Map', 'Top IPs']) {
    const menu = await openSize(user, name);
    const height = menu.getByLabelText('Height');
    expect(height).not.toHaveTextContent(/px/i);
    expect(within(height).getAllByRole('option').map(option => option.textContent)).toEqual([
      'Auto', ...(name === 'Activity History' ? [] : ['5 list rows']),
      '10 list rows', '15 list rows', '20 list rows', '25 list rows', '50 list rows',
    ]);
    await user.selectOptions(menu.getByLabelText('Row span'), '2');
    await user.selectOptions(height, '10 list rows');
    expect(menu.getByLabelText('Row span')).toHaveDisplayValue('Auto');
    expect(height).toHaveValue('entries-10');
  }
  expect(screen.getByLabelText('List entries')).toHaveValue('20');
  await user.click(screen.getByText('Save'));
  view.unmount();

  mountDashboard();
  for (const title of ['Chart', 'Map', 'Top IPs']) {
    const tile = (await screen.findByText(title)).closest('.dashboard-tile')!;
    expect(tile).toHaveAttribute('data-entries', '10');
    expect(tile).toHaveStyle('--visible-entries: 10');
  }
  await user.click(screen.getByRole('button', { name: 'Edit Mode' }));
  await openSize(user, 'World Map');
  expect(screen.getByLabelText('Height')).toHaveDisplayValue('10 list rows');
  await user.selectOptions(screen.getByLabelText('Height'), '');
  expect(screen.getByText('Map').closest('.dashboard-tile')).not.toHaveAttribute('data-entries');
  await user.click(screen.getByText('Cancel'));
  expect(screen.getByText('Map').closest('.dashboard-tile')).toHaveAttribute('data-entries', '10');
});

test('applies height only to single-row cards sharing the same visual row', async () => {
  const user = userEvent.setup();
  mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  const tile = (name: string) => screen.getByRole('group', { name }).closest('.dashboard-tile')!;
  const firstRow = ['Activity History', 'World Map', 'Top Countries'];
  for (const name of [...firstRow, 'Top AS']) {
    Object.defineProperty(tile(name), 'offsetTop', { value: 100 });
  }
  await openSize(user, 'Top AS');
  await user.selectOptions(screen.getByLabelText('Row span'), '2');
  await openSize(user, 'World Map');
  await user.selectOptions(screen.getByLabelText('Height'), 'entries-20');
  await openSize(user, 'Top Countries');
  await user.selectOptions(screen.getByLabelText('Height'), '5 list rows');
  // Activity History needs more space than five rows can provide.
  expect(screen.queryByText('Apply height to row')).toBeNull();
  await user.selectOptions(screen.getByLabelText('Height'), '15 list rows');
  await user.click(screen.getByRole('button', { name: 'Apply height to row' }));
  expect(screen.getByRole('button', { name: 'Heights matched' })).toBeDisabled();
  for (const name of firstRow) expect(tile(name)).toHaveAttribute('data-entries', '15');
  expect(tile('Top AS')).toHaveAttribute('data-multiline');
  expect(tile('Top AS')).not.toHaveAttribute('data-entries');
  expect(tile('Top IPs')).toHaveAttribute('data-entries', '10');
  await user.click(screen.getByText('Cancel'));
  expectDefaultLayout();
});

test('preserves a previously saved fixed height until the user picks a list height', async () => {
  const user = userEvent.setup();
  const ids = ['activity', 'map', 'countries', 'scenarios', 'as', 'ips', 'targets', 'machines'];
  const tiles = ids.map(id => ({ id, hidden: false, height: id === 'map' ? 480 : undefined }));
  localStorage.setItem('dashboard_layout_v1', JSON.stringify({ fit: false, tiles }));
  mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  const map = screen.getByText('Map').closest('.dashboard-tile')!;
  expect(map).toHaveStyle('--height: 480px');
  const menu = await openSize(user, 'World Map');
  const height = menu.getByLabelText('Height');
  expect(height).toHaveDisplayValue('Custom');
  expect(height).not.toHaveTextContent(/px/i);
  await user.selectOptions(height, '10 list rows');
  expect(map).toHaveAttribute('data-entries', '10');
  expect(height).not.toHaveTextContent('Custom');
  await user.click(screen.getByText('Save'));
  expect(JSON.parse(localStorage.getItem('dashboard_layout_v1')!).tiles[1].height).toBe('entries-10');
});

test('dragging snaps to whole list rows and restores intermediate heights on reload', async () => {
  const user = userEvent.setup();
  const view = mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  const card = screen.getByText('Map').closest('.dashboard-tile')!;
  const body = card.querySelector<HTMLElement>('.dashboard-body')!;
  body.style.setProperty('--dashboard-row-height', '40px');
  body.style.setProperty('--dashboard-list-inset', '51px');
  Object.defineProperty(body, 'clientHeight', { value: 451 });
  const handle = Object.assign(card.querySelector('.dashboard-resize')!, {
    setPointerCapture() {}, hasPointerCapture: () => true,
  });
  fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: 578 });
  expect(card).toHaveAttribute('data-entries', '12');
  await openSize(user, 'World Map');
  expect(screen.getByLabelText('Height')).toHaveDisplayValue('12 list rows');
  await user.click(screen.getByText('Save'));
  view.unmount();

  mountDashboard();
  expect((await screen.findByText('Map')).closest('.dashboard-tile')).toHaveAttribute('data-entries', '12');
});

test('rejects invalid stored row, column or entry counts', async () => {
  const user = userEvent.setup();
  const view = mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  await user.click(controls('World Map').getByTitle('Hide'));
  await user.click(screen.getByText('Save'));
  const saved = JSON.parse(localStorage.getItem('dashboard_layout_v1')!);
  view.unmount();
  for (const invalid of [{ columns: 0 }, { rows: 1.5 }, { entries: 51 }]) {
    localStorage.setItem('dashboard_layout_v1', JSON.stringify({ ...saved, ...invalid }));
    const current = mountDashboard();
    expect(await screen.findByText('Map')).toBeVisible();
    current.unmount();
  }
});

test('card size menus keep their labels outside the options and can return to Auto', async () => {
  const user = userEvent.setup();
  mountDashboard();
  await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.click(screen.getByText('Fit to screen'));
  const card = await openSize(user, 'Top Countries');
  for (const [label, value] of [['Column span', '6'], ['Row span', '2'], ['Height', 'entries-5']]) {
    const select = card.getByRole('combobox', { name: label });
    expect(select).toHaveDisplayValue('Auto');
    expect(select).not.toHaveTextContent(label);
    await user.selectOptions(select, value);
    expect(select).toHaveValue(value);
    await user.selectOptions(select, '');
    expect(select).toHaveDisplayValue('Auto');
  }
  await user.click(card.getByRole('button', { name: 'Close' }));
  expect(controls('Top Countries').getByRole('button', { name: 'Size' })).toHaveFocus();
  await openSize(user, 'Top Countries');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(controls('Top Countries').getByRole('button', { name: 'Size' })).toHaveFocus();
});

test.each([
  ['ltr', 200, '6'],
  ['ltr', -200, '2'],
  ['rtl', -200, '6'],
  ['rtl', 200, '2'],
])('resizes a card in %s when its corner is dragged by %ipx', async (direction, distance, span) => {
  const user = userEvent.setup();
  const getComputedStyle = window.getComputedStyle.bind(window);
  // Twelve 88px tracks with a 12px gap: 100px per column.
  const spies = [
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = getComputedStyle(element, pseudo);
      if (!element.classList.contains('dashboard-grid')) return style;
      return { columnGap: '12px', direction, gridTemplateColumns: Array(12).fill('88px').join(' ') } as CSSStyleDeclaration;
    }),
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('dashboard-grid') ? 1188 : 388;
    }),
  ];
  const capture = { setPointerCapture: () => {}, hasPointerCapture: () => true };
  try {
    mountDashboard();
    await user.click(await screen.findByRole('button', { name: 'Edit Mode' }));
    await user.click(screen.getByText('Fit to screen'));
    const card = screen.getByRole('group', { name: 'Top IPs' }).closest('.dashboard-tile')!;
    const handle = Object.assign(card.querySelector('.dashboard-resize')!, capture);
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 500, clientY: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 500 + distance, clientY: 500 });
    await openSize(user, 'Top IPs');
    expect(screen.getByLabelText('Column span')).toHaveValue(span);
    expect(screen.getByLabelText('Height')).toHaveDisplayValue('Auto');
  } finally {
    spies.forEach(spy => spy.mockRestore());
  }
});
