import { isTimeout, isUnanswered } from './request';

/**
 * The request may succeed unchanged later: no answer from the service, also not in time, or it is restarting or busy.
 * An error while reading the content of an answer is final, because the same content would come again.
 */
export function transient(error: unknown) {
  if (isTimeout(error)) return true;
  const status = (error as { status?: number })?.status;
  return status === undefined ? isUnanswered(error) : status === 0 || status === 429 || status >= 500;
}

/** Repeats a request while the service is away or busy and `wanted` holds. Any other failure is final. */
export async function untilAvailable<T>(attempt: () => Promise<T>, wanted: () => boolean): Promise<T> {
  for (let delay = 1000; ; delay = Math.min(delay * 2, 15_000)) {
    try {
      return await attempt();
    } catch (error) {
      if (!transient(error) || !wanted()) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!wanted()) throw new Error('No longer wanted.');
  }
}
