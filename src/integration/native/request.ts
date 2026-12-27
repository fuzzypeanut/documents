export type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

/** The Gateway reads a request for up to 30 seconds. This leaves the service as long to answer. */
const REQUEST_TIMEOUT = 60_000;

export const IMPORT_TIMEOUT = 'The server did not answer in time. The import may still have been saved, so check your documents before importing again.';

export const isTimeout = (error: unknown) => !!error && typeof error === 'object' && 'name' in error && error.name === 'TimeoutError';

/** End a request without an answer, so that a lost connection cannot leave a command busy. */
export function timedRequest(request: Request, timeout = REQUEST_TIMEOUT): Request {
  return (path, options = {}) => {
    const limit = AbortSignal.timeout(timeout);
    return request(path, { ...options, signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit });
  };
}
