import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, test } from 'vitest';
import { SyncStatusContext } from '../../contexts/sync-status-context';
import type { InstanceSyncStatus, SyncStatus } from '../../types';
import { SyncIncompleteNotice } from '../SyncIncompleteNotice';

function status(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return { isSyncing: false, progress: 100, message: '', startedAt: null, completedAt: null, state: 'complete', ...overrides };
}

function instance(id: string, state: InstanceSyncStatus['state'], isSyncing = false): InstanceSyncStatus {
  return {
    instance_id: id,
    instance_name: id.toUpperCase(),
    isSyncing,
    progress: 100,
    message: '',
    startedAt: null,
    completedAt: null,
    state,
  };
}

function renderNotice(syncStatus: SyncStatus | null, path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SyncStatusContext.Provider value={syncStatus}>
        <SyncIncompleteNotice />
      </SyncStatusContext.Provider>
    </MemoryRouter>,
  );
}

describe('SyncIncompleteNotice', () => {
  test.each(['partial', 'failed'] as const)('warns when a single instance sync is %s', (state) => {
    renderNotice(status({ state }));
    expect(screen.getByRole('status')).toHaveTextContent('The last sync did not complete.');
  });

  test.each([
    ['without a status', null],
    ['after a complete sync', status()],
    ['before the first sync', status({ state: 'idle' })],
    ['while a sync runs', status({ isSyncing: true, state: 'partial' })],
  ])('stays hidden %s', (_label, syncStatus) => {
    renderNotice(syncStatus);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('names the instances whose last sync did not complete', () => {
    renderNotice(status({
      state: 'partial',
      instances: [instance('eu', 'partial'), instance('us', 'complete'), instance('ap', 'failed')],
    }));
    expect(screen.getByRole('status')).toHaveTextContent('The last sync of EU, AP did not complete.');
  });

  test('skips instances that are syncing again', () => {
    renderNotice(status({ state: 'partial', instances: [instance('eu', 'failed', true), instance('us', 'complete')] }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('follows the selected instance', () => {
    const syncStatus = status({ state: 'partial', instances: [instance('eu', 'partial'), instance('us', 'complete')] });

    const { unmount } = renderNotice(syncStatus, '/?instance=us');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    unmount();

    renderNotice(syncStatus, '/?instance=eu');
    expect(screen.getByRole('status')).toHaveTextContent('The last sync of EU did not complete.');
  });
});
