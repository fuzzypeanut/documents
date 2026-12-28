import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { AppState } from '../../src/state/app.svelte';
import { createStoredDocument, docToJSON } from '../../src/model/document';
import { schema } from '../../src/model/schema';
import { NativeDocumentRepository } from '../../src/integration/native/documents';
import { timedRequest } from '../../src/integration/native/request';

const failure = (status: number) => Object.assign(new Error('HTTP ' + status), { status });
const content = (text: string) => docToJSON(schema.node('doc', null, [schema.node('paragraph', null, text ? [schema.text(text)] : [])]));
const stored = (id: string) => ({ ...createStoredDocument(id, content(id)), id, accessRole: 'owner' as const, collaborationVersion: 0 });

/** The state without a browser layout. */
function editor(services: object = {}) {
  const load = vi.fn<(id: string) => Promise<any>>();
  const library = vi.fn();
  const app = new AppState({
    native: true, initialDocument: 'file', user: { id: 'ana', name: 'You' }, formats: [], libraryLocation: library, documentLocation: () => {},
    documents: { load, discardPending: () => {} }, revisions: {},
    collaboration: { stepsSince: () => new Promise(() => {}), push: async () => true, subscribe: () => () => {} },
    ...services,
  } as never);
  const view = { state: EditorState.create({ schema }), dispatch() {} };
  app.editor = {
    view, get state() { return view.state; }, run: () => true, refresh() {},
    setDocument(doc: never, plugins: never) { view.state = EditorState.create({ doc, plugins }); },
  } as never;
  return { app, load, library, text: () => view.state.doc.textContent };
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('says that a document did not load, stays read-only and opens it by itself when the service is back', async () => {
  const { app, load, text } = editor();
  load.mockRejectedValueOnce(failure(503)).mockRejectedValueOnce(new DOMException('No answer', 'TimeoutError')).mockResolvedValue(stored('file'));
  await app.start();
  expect([app.loading, app.loadFailed, app.reopening, app.readOnly]).toEqual([false, 'file', false, true]);
  await vi.advanceTimersByTimeAsync(1000);
  expect([load.mock.calls.length, app.loadFailed, app.readOnly]).toEqual([2, 'file', true]);
  await vi.advanceTimersByTimeAsync(2000);
  expect([load.mock.calls.length, app.loadFailed, app.readOnly, text()]).toEqual([3, '', false, 'file']);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(load).toHaveBeenCalledTimes(3);
});

it('leaves a refused document to the member', async () => {
  const { app, load, library } = editor();
  load.mockRejectedValueOnce(failure(403)).mockResolvedValue(stored('file'));
  await app.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect([load.mock.calls.length, app.loadFailed, app.readOnly, library.mock.calls.length]).toEqual([1, 'file', true, 0]);
  await app.reopen(app.loadFailed);
  expect([app.loadFailed, app.readOnly]).toEqual(['', false]);
});

it('says that a malformed answer did not load, without asking again by itself or writing', async () => {
  const request = vi.fn(async (): Promise<any> => null);
  const { app } = editor({ documents: new NativeDocumentRepository(timedRequest(request)) });
  await app.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect([request.mock.calls.length, app.loadFailed, app.reopening, app.readOnly]).toEqual([1, 'file', false, true]);
});

it('still waits for a service that gives no answer', async () => {
  const request = vi.fn(async (): Promise<any> => ({ ...stored('file'), role: 'owner', revision: 1 }))
    .mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const { app, text } = editor({ documents: new NativeDocumentRepository(timedRequest(request)) });
  await app.start();
  await vi.advanceTimersByTimeAsync(3000);
  expect([request.mock.calls.length, app.loadFailed, text()]).toEqual([3, '', 'file']);
});

it('uses only the newest attempt', async () => {
  const { app, load, text } = editor();
  let late: (value: unknown) => void = () => {};
  load.mockRejectedValueOnce(failure(503)).mockReturnValueOnce(new Promise(resolve => { late = resolve; })).mockResolvedValue(stored('file'));
  await app.start();
  await vi.advanceTimersByTimeAsync(1000); // The automatic attempt gets no answer yet.
  await app.reopen(app.loadFailed);
  expect([text(), app.readOnly, app.reopening]).toEqual(['file', false, false]);
  late({ ...stored('file'), content: content('Old answer') });
  await vi.advanceTimersByTimeAsync(60_000);
  expect([text(), app.readOnly, app.reopening, load.mock.calls.length]).toEqual(['file', false, false, 3]);
});

it('stops when the editor closes, also when the answer still arrives', async () => {
  const { app, load, library, text } = editor();
  let late: (value: unknown) => void = () => {};
  load.mockRejectedValueOnce(failure(503)).mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
  await app.start();
  await vi.advanceTimersByTimeAsync(1000);
  app.close();
  late(stored('file'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect([load.mock.calls.length, text(), library.mock.calls.length]).toEqual([2, '', 0]);
});

it('keeps unsent text and its draft until the member asks for the saved revision again', async () => {
  const events: string[] = [];
  let deleted: () => void = () => {};
  const journal = {
    remember() {}, confirmed() { events.push('dropped'); },
    close: () => new Promise<void>(resolve => { deleted = () => { events.push('gone'); resolve(); }; }),
    async recovery() { events.push('searched'); },
  };
  const { app, load } = editor({ localDraft: () => journal });
  load.mockResolvedValue(stored('file'));
  await app.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(['searched']);
  app.unsent = true;
  app.saveStatus = 'error';
  await app.reloadFromStorage();
  load.mockRejectedValueOnce(failure(503));
  await (app.dialog!.data!.onConfirm as () => Promise<void>)();
  await vi.advanceTimersByTimeAsync(60_000);
  expect([load.mock.calls.length, app.loadFailed, app.unsent, app.readOnly]).toEqual([2, 'file', true, true]);
  expect(events).toEqual(['searched']);
  // The draft goes once the saved revision is open, and it is gone before the search for older drafts.
  await app.reopen(app.loadFailed);
  await vi.advanceTimersByTimeAsync(0);
  expect([app.unsent, app.readOnly, events]).toEqual([false, false, ['searched', 'dropped']]);
  deleted();
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(['searched', 'dropped', 'gone', 'searched']);
});
