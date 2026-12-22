/**
 * Small concurrency primitives shared by the session and browser layers.
 */

/** Sleep that rejects as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * FIFO mutual exclusion for async work.
 *
 * A waiter whose `signal` aborts leaves the queue immediately; work that has
 * already started is never interrupted by the lock (it must observe the signal
 * itself), so the lock is only released once the protected resource is really
 * idle.
 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private holders = 0;

  /** True while work is running or queued. */
  get busy(): boolean {
    return this.holders > 0;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.holders++;

    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));

    try {
      await waitOrAbort(previous, signal);
    } catch (error) {
      // Left the queue early: later waiters still have to wait for the work
      // ahead of us, so pass the baton only once that has finished.
      void previous.then(release);
      this.holders--;
      throw error;
    }

    try {
      return await fn();
    } finally {
      this.holders--;
      release();
    }
  }
}

function waitOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    });
  });
}
