/**
 * `navigator.locks` with Web Locks semantics the session code relies on: one exclusive holder per
 * name, granted FIFO, not re-entrant (a request made inside a held callback waits behind it), and a
 * queued request rejects with AbortError if its signal fires before the grant. Shared by every tab,
 * like the browser's lock manager.
 */

type LockCallback = (lock: { name: string; mode: 'exclusive' }) => unknown;

export interface WebLocksStub {
  /** Takes the lock as an outside holder (another tab). Resolves with its release once granted. */
  acquire(name: string): Promise<() => void>;
  /** Requests waiting for `name`, the holder excluded. */
  waiting(name: string): number;
  uninstall(): void;
}

function abortError(): DOMException {
  return new DOMException('The lock request was aborted.', 'AbortError');
}

export function installWebLocks(): WebLocksStub {
  const queues = new Map<string, (() => void)[]>();
  const held = new Set<string>();

  const queue = (name: string) => {
    let entries = queues.get(name);
    if (!entries) {
      entries = [];
      queues.set(name, entries);
    }
    return entries;
  };

  const pump = (name: string) => {
    if (held.has(name)) return;
    const next = queue(name).shift();
    if (!next) return;
    held.add(name);
    // A browser grants as a task, so the releasing holder's continuation runs first.
    setTimeout(next, 0);
  };

  const release = (name: string) => {
    held.delete(name);
    pump(name);
  };

  function request(
    name: string,
    optionsOrCallback: { signal?: AbortSignal } | LockCallback,
    maybeCallback?: LockCallback,
  ): Promise<unknown> {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
    const signal = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback.signal;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        Promise.resolve()
          .then(() => callback({ name, mode: 'exclusive' }))
          .then(resolve, reject)
          .finally(() => release(name));
      };
      const onAbort = () => {
        const entries = queue(name);
        const index = entries.indexOf(grant);
        if (index < 0) return;
        entries.splice(index, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue(name).push(grant);
      pump(name);
    });
  }

  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request, query: async () => ({ held: [], pending: [] }) },
  });

  return {
    acquire: (name) =>
      new Promise((granted) => {
        void request(
          name,
          () =>
            new Promise<void>((done) => {
              granted(done);
            }),
        );
      }),
    waiting: (name) => queue(name).length,
    uninstall: () => {
      delete (navigator as { locks?: unknown }).locks;
    },
  };
}
