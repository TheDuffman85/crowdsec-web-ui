import { performance, type EventLoopUtilization } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';

/**
 * Hands unused heap memory back to the operating system after a burst of work.
 *
 * Building the dashboard index or handling a large refresh allocates a lot of
 * short-lived objects. V8 frees them, but keeps the emptied pages for later: a
 * process with 50 MB of live data went on occupying 170 MB of heap, however long
 * it stayed quiet. Only a full collection releases those pages.
 */

const CHECK_INTERVAL_MS = 10_000;
/** A collection pauses the process for 20 ms with a small heap, so it has to be worth it. */
const MIN_RECLAIMABLE_BYTES = 48 * 1024 * 1024;
/** The pause grows with the live heap, so a larger heap has to grow by more in between. */
const MIN_RECLAIMABLE_SHARE = 0.5;
/** Share of the last interval the event loop was busy, above which a pause could be noticed. */
const MAX_BUSY_SHARE = 0.1;

type HeapUsage = Pick<NodeJS.MemoryUsage, 'heapTotal' | 'external'>;

export interface HeapTrimmerOptions {
  intervalMs?: number;
  collect?: (() => void) | null;
  memoryUsage?: () => HeapUsage;
  /** Busy share of the event loop since the previous call. */
  busyShare?: () => number;
}

/** Node only exposes its collector on request; enabling it here avoids a command-line flag. */
export function createHeapCollector(): (() => void) | null {
  try {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as ((options: object) => void) | undefined;
    // Other collections keep the emptied pages.
    return typeof gc === 'function'
      ? () => gc({ type: 'major', execution: 'sync', flavor: 'last-resort' })
      : null;
  } catch {
    return null;
  }
}

function createBusyShareMeter(): () => number {
  let previous: EventLoopUtilization = performance.eventLoopUtilization();
  return () => {
    const current = performance.eventLoopUtilization();
    const { utilization } = performance.eventLoopUtilization(current, previous);
    previous = current;
    return utilization;
  };
}

/** Starts watching the heap of this process; returns a function that stops it. */
export function startHeapTrimmer(options: HeapTrimmerOptions = {}): () => void {
  const collect = options.collect === undefined ? createHeapCollector() : options.collect;
  if (!collect) return () => undefined;
  const memoryUsage = options.memoryUsage ?? (() => process.memoryUsage());
  const busyShare = options.busyShare ?? createBusyShareMeter();
  const occupied = (): number => {
    const usage = memoryUsage();
    return usage.heapTotal + usage.external;
  };
  // Size right after the last collection, which is what another one could get back to.
  let settledBytes = 0;
  const timer = setInterval(() => {
    const busy = busyShare();
    if (busy > MAX_BUSY_SHARE) return;
    const bytes = occupied();
    // Live data may have shrunk without a collection of ours.
    settledBytes = Math.min(settledBytes, bytes);
    if (bytes - settledBytes < Math.max(MIN_RECLAIMABLE_BYTES, settledBytes * MIN_RECLAIMABLE_SHARE)) return;
    collect();
    settledBytes = occupied();
  }, options.intervalMs ?? CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
