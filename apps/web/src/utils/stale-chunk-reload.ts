const RELOADED_AT_KEY = 'the-drop:stale-chunk-reload';
const RETRY_WINDOW_MS = 60_000;

/** A deploy replaces the hashed assets, so a tab that loaded the old index.html can ask for a
 * route chunk that no longer exists. Vite fires `vite:preloadError` when a lazy import fails;
 * this reloads the tab so it picks up the new index.html. It reloads at most once a minute per
 * tab: a failure inside that window goes through to the error boundary, so a chunk that is
 * really missing doesn't keep reloading. Without sessionStorage there is no guard, so it
 * doesn't reload at all. */
export function reloadOnStaleChunk(win: Window = window): void {
  win.addEventListener('vite:preloadError', (event) => {
    const now = Date.now();
    try {
      const last = Number(win.sessionStorage.getItem(RELOADED_AT_KEY));
      if (now - last < RETRY_WINDOW_MS) return;
      win.sessionStorage.setItem(RELOADED_AT_KEY, String(now));
    } catch {
      return;
    }
    event.preventDefault();
    win.location.reload();
  });
}
