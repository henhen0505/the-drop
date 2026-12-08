import { logger } from './logger';

/** Detached tasks allowed in flight at once. Past it a task is dropped and logged, never queued. */
export const DETACHED_MAX_IN_FLIGHT = 100;

const inFlight = new Set<Promise<void>>();

/**
 * Runs `fn` a microtask later, outside the caller's request. Nothing awaits it: a rejection or a
 * synchronous throw is logged under `err` and swallowed, so it can never become an unhandled
 * rejection (Node 22 exits the process on one).
 */
export function runDetached(task: string, fn: () => unknown): void {
  if (inFlight.size >= DETACHED_MAX_IN_FLIGHT) {
    safeLog(() =>
      logger.warn({ event: 'detached_task', task, outcome: 'dropped' }, 'Detached task dropped'),
    );
    return;
  }
  const settled: Promise<void> = Promise.resolve()
    .then(fn)
    .then(
      () => undefined,
      (err: unknown) =>
        safeLog(() =>
          logger.error(
            { event: 'detached_task', task, outcome: 'failed', err },
            'Detached task failed',
          ),
        ),
    )
    .finally(() => {
      inFlight.delete(settled);
    });
  inFlight.add(settled);
}

/** Resolves when every task in flight now has settled. For tests, and for a future shutdown hook. */
export async function settleDetached(): Promise<void> {
  await Promise.all([...inFlight]);
}

function safeLog(write: () => void): void {
  try {
    write();
  } catch {
    // A failing logger must not reject a detached task.
  }
}
