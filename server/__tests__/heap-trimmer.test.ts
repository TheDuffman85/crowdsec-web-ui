import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createHeapCollector, startHeapTrimmer } from '../heap-trimmer';

const MB = 1024 * 1024;

describe('heap trimmer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function start(initialMb: number, settledMb: number) {
    const state = { heapMb: initialMb, settledMb, busy: 0 };
    const collect = vi.fn(() => { state.heapMb = state.settledMb; });
    const stop = startHeapTrimmer({
      intervalMs: 1_000,
      collect,
      memoryUsage: () => ({ heapTotal: state.heapMb * MB, external: 0 }),
      busyShare: () => state.busy,
    });
    return { state, collect, stop };
  }

  test('collects after a burst and then only once enough memory has built up again', () => {
    const { state, collect, stop } = start(170, 50);
    vi.advanceTimersByTime(1_000);
    expect(collect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(collect).toHaveBeenCalledTimes(1);

    state.heapMb = 50 + 47;
    vi.advanceTimersByTime(5_000);
    expect(collect).toHaveBeenCalledTimes(1);
    state.heapMb = 50 + 48;
    vi.advanceTimersByTime(1_000);
    expect(collect).toHaveBeenCalledTimes(2);
    stop();
  });

  test('requires more growth of a large heap, whose collection takes longer', () => {
    const { state, collect, stop } = start(600, 400);
    vi.advanceTimersByTime(1_000);
    expect(collect).toHaveBeenCalledTimes(1);
    state.heapMb = 599;
    vi.advanceTimersByTime(5_000);
    expect(collect).toHaveBeenCalledTimes(1);
    state.heapMb = 600;
    vi.advanceTimersByTime(1_000);
    expect(collect).toHaveBeenCalledTimes(2);
    stop();
  });

  test('waits for a quiet moment and stops on request', () => {
    const { state, collect, stop } = start(300, 60);
    state.busy = 0.5;
    vi.advanceTimersByTime(10_000);
    expect(collect).not.toHaveBeenCalled();
    state.busy = 0.05;
    vi.advanceTimersByTime(1_000);
    expect(collect).toHaveBeenCalledTimes(1);

    stop();
    state.heapMb = 500;
    vi.advanceTimersByTime(10_000);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  test('measures from the smaller size when live data was released in between', () => {
    const { state, collect, stop } = start(400, 300);
    vi.advanceTimersByTime(1_000);
    state.heapMb = 100;
    vi.advanceTimersByTime(1_000);
    state.heapMb = 160;
    vi.advanceTimersByTime(1_000);
    expect(collect).toHaveBeenCalledTimes(2);
    stop();
  });

  test('does nothing without a collector', () => {
    const memoryUsage = vi.fn(() => ({ heapTotal: 1_000 * MB, external: 0 }));
    startHeapTrimmer({ intervalMs: 1_000, collect: null, memoryUsage })();
    vi.advanceTimersByTime(5_000);
    expect(memoryUsage).not.toHaveBeenCalled();
  });

  test('uses the collector and event loop of this process by default', () => {
    const collect = createHeapCollector();
    expect(collect).toBeTypeOf('function');
    expect(() => collect!()).not.toThrow();

    const memoryUsage = vi.fn(() => ({ heapTotal: 0, external: 0 }));
    const stop = startHeapTrimmer({ intervalMs: 1_000, memoryUsage });
    vi.advanceTimersByTime(1_000);
    stop();
  });
});
