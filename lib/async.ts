/**
 * Small Promise utilities used by the API routes.
 *
 * Event-loop notes: `await` resumes in a microtask, while setTimeout schedules a macrotask. sleep() therefore
 * gives control back to the event loop, so other requests and I/O callbacks run while we wait (used for OCR
 * polling and retry backoff). Nothing here blocks the thread.
 */

/** Resolve after `ms` milliseconds without blocking the event loop (a setTimeout macrotask). */
export function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Reject if `promise` does not settle within `ms`. The timer is always cleared so it cannot keep the process alive. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message = `Timed out after ${ms} ms`) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export type RetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Return false to stop retrying (e.g. for errors that will never succeed). */
  shouldRetry?: (error: unknown) => boolean;
  /** Injected for tests; defaults to sleep(). */
  wait?: (ms: number) => Promise<void>;
};

/**
 * Retry an async operation with exponential backoff and jitter: delay = min(max, base * 2^attempt) * (0.5..1).
 * Used for transient upstream failures such as a LiveKit API call that briefly fails.
 */
export async function retry<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions = {}) {
  const { attempts = 3, baseDelayMs = 200, maxDelayMs = 2_000, shouldRetry = () => true, wait = sleep } = options;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1 || !shouldRetry(error)) break;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt) * (0.5 + Math.random() / 2);
      await wait(delay);
    }
  }
  throw lastError;
}
