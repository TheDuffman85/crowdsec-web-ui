import type { DatabaseWorker } from './database-worker';

export type WorkerReadyMessage = { ready: true };

/** How long a database process may stay without work before it exits to free its memory. */
export const WORKER_IDLE_TIMEOUT_MS = 60_000;

export function isWorkerReadyMessage(message: unknown): message is WorkerReadyMessage {
  return typeof message === 'object' && message !== null && (message as WorkerReadyMessage).ready === true;
}

export function terminateWorker(worker: DatabaseWorker): void {
  void worker.terminate();
}
