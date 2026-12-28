export type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

/** The Gateway reads a request for up to 30 seconds. This leaves the service as long to answer. */
const WRITE_LIMIT = 60_000;
/** The Gateway sets no limit on an answer, and a large document takes minutes on a slow connection. */
const READ_LIMIT = 30 * 60_000;

export const IMPORT_TIMEOUT = 'The server did not answer in time. The import may still have been saved, so check your documents before importing again.';

export const isTimeout = (error: unknown) => !!error && typeof error === 'object' && 'name' in error && error.name === 'TimeoutError';

const unanswered = new WeakSet<object>();

/**
 * The Shell's request reports a lost connection as a TypeError, and an answer that is not JSON, such as a page of a proxy,
 * as a SyntaxError. A defect in our own code or in stored content gives the same types. This tells them apart.
 */
export const isUnanswered = (error: unknown) => unanswered.has(error as object);

/** Work that sends edits waits for a pull, and each pull is a small part of the history. */
export const PULL_LIMIT = 5 * 60_000;

/** End a request without an answer, so that a lost connection cannot leave a command busy. */
// The search for people to share with is a read sent as POST. The shorter limit suits it.
export function timedRequest(request: Request, writeLimit = WRITE_LIMIT, readLimit = READ_LIMIT): Request {
  return async (path, options = {}) => {
    const limit = AbortSignal.timeout((options.method ?? 'GET') === 'GET' ? readLimit : writeLimit);
    try {
      return await request(path, { ...options, signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit });
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) unanswered.add(error);
      throw error;
    }
  };
}
