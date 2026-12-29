import { ApiError } from './api';

// The server shares two transfer slots between uploads and private downloads.
// Serialize reads in each tab, leaving room for an upload or another tab.
let tail: Promise<void> = Promise.resolve();
function enqueue<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  const next = tail.then(() => {
    signal?.throwIfAborted();
    if (!signal) return read();
    // Release the slot immediately on cancellation, even if a late response is still draining.
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve().then(() => { signal.throwIfAborted(); return read(); })
        .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  });
  tail = next.then(() => {}, () => {});
  return next;
}

export async function readAssetBytes(signal: AbortSignal | undefined, read: () => Promise<Blob>): Promise<Blob> {
  try { return await enqueue(signal, read); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429 || error.retryAfter === null || error.retryAfter > 60) throw error;
    const delay = Math.max(1, error.retryAfter) * 1000;
    await new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const timer = window.setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, delay);
      function abort() { window.clearTimeout(timer); reject(signal?.reason); }
      signal?.addEventListener('abort', abort, { once: true });
    });
    return enqueue(signal, read);
  }
}
