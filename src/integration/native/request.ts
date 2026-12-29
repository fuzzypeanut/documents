export type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

/** How long a write may take, apart from the time that a slow connection needs for its body. */
const WRITE_LIMIT = 60_000;
/** The Gateway reads a request for up to five minutes. That is enough for the largest one, 4 MiB, at 14 KB each second. */
const BODY_LIMIT = 5 * 60_000;
const BYTES_PER_MS = 14;
const uploadTime = (body: RequestInit['body']) =>
  typeof body === 'string' ? Math.min(Math.ceil(new Blob([body]).size / BYTES_PER_MS), BODY_LIMIT) : 0;
/** The Gateway sets no limit on an answer, and a large document takes minutes on a slow connection. */
const READ_LIMIT = 30 * 60_000;

export const IMPORT_TIMEOUT = 'The server did not answer in time. The import may still have been saved, so check your documents before importing again.';

export const isTimeout = (error: unknown) => !!error && typeof error === 'object' && 'name' in error && error.name === 'TimeoutError';

/** The text for a refusal that trying again cannot change, or OTHERWISE. */
export const explained = (error: unknown, otherwise: string) =>
  !!error && typeof error === 'object' && 'code' in error && error.code === 'STORAGE_LIMIT'
    ? 'The space for your documents is full, so no new one can be stored. Deleting documents does not free space. An administrator can raise the limit.'
    : otherwise;

/**
 * The service itself says that the member may not have the document, or that it does not exist. A proxy on the way can
 * answer with the same status, but not with these codes.
 */
export const isRefused = (error: unknown) => {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  return (status === 403 && code === 'ACCESS_DENIED') || (status === 404 && code === 'DOCUMENT_NOT_FOUND');
};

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
    const limit = AbortSignal.timeout((options.method ?? 'GET') === 'GET' ? readLimit : writeLimit + uploadTime(options.body));
    try {
      return await request(path, { ...options, signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit });
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) unanswered.add(error);
      throw error;
    }
  };
}
