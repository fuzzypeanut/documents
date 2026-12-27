import { describe, expect, it } from 'vitest';
import { createStoredDocument, SCHEMA_VERSION } from '../../src/model/document';
import { schema } from '../../src/model/schema';
import { isOutdated, NativeCollaboration } from '../../src/integration/native/collaboration';
import { isTimeout, timedRequest } from '../../src/integration/native/request';
import { DocumentConflict, NativeDocumentRepository } from '../../src/integration/native/documents';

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

describe('the native request limit', () => {
  const unanswered = <T>(_path: string, options?: RequestInit) =>
    new Promise<T>((_resolve, reject) => options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)));

  it('ends an import save that gets no answer', async () => {
    const save = new NativeDocumentRepository(timedRequest(unanswered, 20)).save(createStoredDocument());
    expect(isTimeout(await save.catch(error => error))).toBe(true);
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

  // An open editor drops attributes it does not know. When this fails, raise both schema versions with the change.
  it('covers these attributes', () => {
    const shape = Object.values({ ...schema.nodes, ...schema.marks }).map(type => [type.name, ...Object.keys(type.spec.attrs ?? {})].join(' '));
    expect([SCHEMA_VERSION, ...shape]).toMatchInlineSnapshot(`
      [
        1,
        "doc page headerFooter formatChange",
        "paragraph formatChange breakChange style align indent firstIndent rightIndent lineHeight spaceBefore spaceAfter",
        "text",
        "hard_break",
        "image src alt title width height wrap",
        "horizontal_rule",
        "page_break section formatChange",
        "bullet_list listStyle",
        "ordered_list order listStyle",
        "list_item checked",
        "table",
        "table_row rowChange",
        "table_cell colspan rowspan colwidth formatChange background",
        "table_header colspan rowspan colwidth formatChange background",
        "link href title",
        "bold",
        "italic",
        "underline",
        "strike",
        "superscript",
        "subscript",
        "fontFamily family",
        "fontSize size",
        "color color",
        "highlight color",
        "reviewChange id actor time kind source before",
        "comment id",
      ]
    `);
  });
});
