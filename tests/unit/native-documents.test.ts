import { describe, expect, it, vi } from 'vitest';
import { createStoredDocument, SCHEMA_VERSION } from '../../src/model/document';
import { schema } from '../../src/model/schema';
import { isOutdated, NativeCollaboration } from '../../src/integration/native/collaboration';
import { explained, isTimeout, timedRequest } from '../../src/integration/native/request';
import { DocumentConflict, NativeDocumentRepository, NativeRevisionService } from '../../src/integration/native/documents';

describe('native Documents persistence adapter', () => {
  it('reuses the write key after an ambiguous response and uses the authoritative revision', async () => {
    const writes: { method?: string; key: string | null; match: string | null; path: string }[] = [];
    const serverId = 'bffffa2f-48e8-4113-9d7c-d0c24c34b64e';
    const store = new NativeDocumentRepository(async <T>(path: string, options?: RequestInit) => {
      const headers = new Headers(options?.headers);
      writes.push({ method: options?.method, key: headers.get('Idempotency-Key'), match: headers.get('If-Match'), path });
      if (writes.length === 1) throw new TypeError('Response dropped');
      return { id: serverId, revision: writes.length === 2 ? 1 : 2 } as T;
    });
    const document = createStoredDocument('Personal draft');
    await expect(store.save(document)).rejects.toThrow('Response dropped');
    document.id = await store.save(document);
    document.title = 'Revised draft';
    await store.save(document);
    expect(writes[0].key).toBe(writes[1].key);
    expect(writes[2]).toMatchObject({ method: 'PUT', match: '"1"', path: '/documents?id=' + serverId });
  });

  it('reports a stale save without silently changing the expected revision', async () => {
    const attempts: (string | null)[] = [];
    const doc = createStoredDocument();
    const store = new NativeDocumentRepository(async <T>(_path: string, options?: RequestInit) => {
      if (!options?.method) return { ...doc, revision: 4, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as T;
      attempts.push(new Headers(options.headers).get('If-Match'));
      throw Object.assign(new Error('Stale'), { status: 412 });
    });
    await store.load(doc.id);
    await expect(store.save(doc)).rejects.toBeInstanceOf(DocumentConflict);
    await expect(store.save(doc)).rejects.toBeInstanceOf(DocumentConflict);
    expect(attempts).toEqual(['"4"', '"4"']);
  });
});

describe('the limits of the stored documents', () => {
  it('names the reason and the remedy when no document can be stored, and nothing else', () => {
    const refused = Object.assign(new Error('Full'), { status: 413, code: 'STORAGE_LIMIT' });
    expect(explained(refused, 'Try again.')).toMatch(/space for your documents is full.*Deleting documents does not free space.*administrator/);
    expect(explained(Object.assign(new Error('Large'), { status: 413, code: 'DOCUMENT_TOO_LARGE' }), 'Try again.')).toBe('Try again.');
    expect(explained(undefined, 'Try again.')).toBe('Try again.');
  });

  it('knows whether the history has space for the version before a large change', async () => {
    const answers = [{ items: [], nextVersion: null, paused: true }, { items: [], nextVersion: null }];
    const history = new NativeRevisionService(async <T>() => answers.shift() as T, { id: 'ana', name: 'You' } as never);
    await history.list('one');
    expect(history.paused).toBe(true);
    await history.list('two');
    expect(history.paused).toBe(false);
  });
});

describe('the native request limit', () => {
  const unanswered = <T>(_path: string, options?: RequestInit) =>
    new Promise<T>((_resolve, reject) => options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)));

  it('ends an import save that gets no answer', async () => {
    const save = new NativeDocumentRepository(timedRequest(unanswered, 20)).save(createStoredDocument());
    expect(isTimeout(await save.catch(error => error))).toBe(true);
  });

  it('lets a slow download finish', async () => {
    const slow = <T>(_path: string, options?: RequestInit) => new Promise<T>((resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
      setTimeout(() => resolve('content' as T), 80);
    });
    for (const options of [undefined, { method: 'GET' }]) expect(await timedRequest(slow, 10)('/documents?id=1', options)).toBe('content');
    expect(isTimeout(await timedRequest(slow, 10)('/documents', { method: 'POST' }).catch(error => error))).toBe(true);
  });

  it('gives a large write the time that the Gateway allows, and a small one no more than before', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const request = timedRequest(async <T>() => undefined as T);
    for (const body of ['x'.repeat(4 * 1024 * 1024), 'ä'.repeat(1024 * 1024), 'x'.repeat(14_000), undefined, 'x'.repeat(24 * 1024 * 1024)]) {
      await request('/documents', { method: 'POST', body });
    }
    expect(limit.mock.calls).toEqual([[359_594], [209_797], [61_000], [60_000], [360_000]]);
    limit.mockRestore();
  });

  it('gives a collaboration pull less time than a document', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const request = timedRequest(async <T>() => ({ steps: [], clientIDs: [] }) as T);
    await new NativeCollaboration(request).stepsSince('d', 1);
    expect(Math.min(...limit.mock.calls.map(([time]) => time))).toBe(5 * 60_000);
    limit.mockClear();
    await request('/documents?id=d');
    expect(limit.mock.calls).toEqual([[30 * 60_000]]);
    limit.mockRestore();
  });

  it('keeps the signal of the caller', async () => {
    const caller = new AbortController();
    const search = timedRequest(unanswered)('/library', { signal: caller.signal });
    caller.abort();
    const error = await search.catch((reason: Error) => reason) as Error;
    expect([error.name, isTimeout(error)]).toEqual(['AbortError', false]);
  });
});

describe('the document schema version', () => {
  it('is sent with steps, and stops an editor that does not match before it applies any', async () => {
    let body = '';
    let served = SCHEMA_VERSION;
    const authority = new NativeCollaboration(async <T>(_path: string, options?: RequestInit) => {
      if (options?.body) body = options.body as string;
      return { accepted: true, steps: [], clientIDs: [], schemaVersion: served } as T;
    });
    await authority.push('d', 3, [{}], 'a');
    expect(JSON.parse(body)).toMatchObject({ version: 3, schemaVersion: SCHEMA_VERSION });
    await authority.stepsSince('d', 3);
    served++;
    expect(isOutdated(await authority.stepsSince('d', 3).catch(error => error))).toBe(true);
  });

  // An open editor drops attributes it does not know and cannot build content it does not allow. When this fails,
  // raise both schema versions with the change. Values inside an attribute, such as formatChange.before, are not
  // covered: raise the versions by hand when their fields change.
  it('covers these attributes and content rules', () => {
    const shape = Object.values({ ...schema.nodes, ...schema.marks }).map(type => {
      const { attrs, content, marks, group, excludes } = type.spec;
      return [type.name, ...Object.keys(attrs ?? {}), ...Object.entries({ content, marks, group, excludes })
        .filter(([, rule]) => rule !== undefined).map(([name, rule]) => `${name}=(${rule})`)].join(' ');
    });
    expect([SCHEMA_VERSION, ...shape]).toMatchInlineSnapshot(`
      [
        2,
        "doc page headerFooter formatChange content=(block+)",
        "paragraph formatChange breakChange style align indent firstIndent rightIndent lineHeight spaceBefore spaceAfter content=(inline*) group=(block)",
        "text group=(inline)",
        "hard_break group=(inline)",
        "image src alt title width height wrap group=(inline)",
        "horizontal_rule group=(block)",
        "page_break section formatChange group=(block)",
        "inserted_content interface major provider source reference live alt width name takenAt outdated table picture group=(block)",
        "bullet_list listStyle content=(list_item+) group=(block)",
        "ordered_list order listStyle content=(list_item+) group=(block)",
        "list_item checked content=(paragraph block*)",
        "table content=(table_row+) group=(block)",
        "table_row rowChange content=((table_cell | table_header)*)",
        "table_cell colspan rowspan colwidth formatChange background content=(block+)",
        "table_header colspan rowspan colwidth formatChange background content=(block+)",
        "link href title",
        "bold",
        "italic",
        "underline",
        "strike",
        "superscript excludes=(subscript)",
        "subscript excludes=(superscript)",
        "fontFamily family",
        "fontSize size",
        "color color",
        "highlight color",
        "reviewChange id actor time kind source before",
        "comment id excludes=()",
      ]
    `);
  });
});
