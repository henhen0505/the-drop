import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadOnStaleChunk } from './stale-chunk-reload';

function fakeWindow(storage: Pick<Storage, 'getItem' | 'setItem'>) {
  const target = new EventTarget();
  const reload = vi.fn();
  const win = {
    addEventListener: target.addEventListener.bind(target),
    sessionStorage: storage,
    location: { reload },
  } as unknown as Window;
  // Returns true when a listener called preventDefault, as Vite checks.
  const failChunk = () => {
    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { win, reload, failChunk };
}

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

describe('reloadOnStaleChunk', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reloads once on a failed chunk and stops Vite rethrowing', () => {
    const { win, reload, failChunk } = fakeWindow(memoryStorage());
    reloadOnStaleChunk(win);

    expect(failChunk()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('lets a second failure inside a minute through, so a missing chunk does not keep reloading', () => {
    const storage = memoryStorage();
    const first = fakeWindow(storage);
    reloadOnStaleChunk(first.win);
    first.failChunk();

    // The reloaded page installs the handler again and shares the tab's sessionStorage.
    vi.advanceTimersByTime(59_999);
    const second = fakeWindow(storage);
    reloadOnStaleChunk(second.win);
    expect(second.failChunk()).toBe(false);
    expect(second.reload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(second.failChunk()).toBe(true);
    expect(second.reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload when sessionStorage is unavailable', () => {
    const { win, reload, failChunk } = fakeWindow({
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
    });
    reloadOnStaleChunk(win);

    expect(failChunk()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
