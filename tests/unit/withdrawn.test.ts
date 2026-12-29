import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { EditorState } from 'prosemirror-state';
import { AppState } from '../../src/state/app.svelte';
import Withdrawn from '../../src/integration/native/Withdrawn.svelte';
import { createStoredDocument, docToJSON } from '../../src/model/document';
import { schema } from '../../src/model/schema';

const failure = (status: number, code?: string) => Object.assign(new Error('HTTP ' + status), { status, code });
const missing = failure(404, 'DOCUMENT_NOT_FOUND');
const content = docToJSON(schema.node('doc', null, [schema.node('paragraph', null, [schema.text('Shared words')])]));
const stored = { ...createStoredDocument('Plan', content), id: 'file', accessRole: 'editor' as const, collaborationVersion: 0 };

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
let page: object | undefined;
afterEach(async () => { if (page) await unmount(page); page = undefined; document.body.innerHTML = ''; vi.useRealTimers(); vi.restoreAllMocks(); });

/** An open document, without a browser layout. The connection asks the service every 800 ms. */
async function open(services: object = {}, draftFails = false) {
  const events: string[] = [];
  const pull = vi.fn(async (): Promise<any> => ({ steps: [], clientIDs: [], version: 0, role: 'editor' }));
  const load = vi.fn(async (): Promise<any> => stored);
  const library = vi.fn();
  const formats = [{ id: 'fpdoc', export: vi.fn() }];
  const app = new AppState({
    native: true, initialDocument: 'file', user: { id: 'ana', name: 'You' }, formats, libraryLocation: library, documentLocation: () => {},
    documents: { load, rename: async () => { throw missing; } }, revisions: {},
    collaboration: { stepsSince: pull, push: async () => { throw failure(503); },
      subscribe: (_: string, tick: () => void) => { const timer = setInterval(tick, 800); return () => clearInterval(timer); } },
    localDraft: (_: string, failed: (failed: boolean) => void) => ({
      remember(draft: () => unknown) { events.push(JSON.stringify(draft())); if (draftFails) failed(true); },
      confirmed() { events.push('dropped'); }, async close() { events.push('closed'); }, async recovery() { events.push('searched'); },
    }),
    ...services,
  } as never);
  const view = { state: EditorState.create({ schema }), dispatch() {} };
  app.editor = {
    view, get state() { return view.state; }, run: () => true, refresh() {},
    setDocument(doc: never, plugins: never) { view.state = EditorState.create({ doc, plugins }); },
  } as never;
  await app.start();
  await vi.advanceTimersByTimeAsync(1000);
  const type = (words: string) => {
    const tr = view.state.tr.insertText(words, 1);
    view.state = view.state.apply(tr);
    (app as any).onTransaction(tr, view.state);
  };
  return { app, pull, load, library, formats, events, type, text: () => view.state.doc.textContent };
}

it('clears the document after the service refused it several times, and keeps the unsent edits in their draft', async () => {
  const { app, pull, load, library, events, type, text } = await open();
  type('Mine. ');
  pull.mockRejectedValue(missing);
  await vi.advanceTimersByTimeAsync(10_000);
  expect([app.withdrawn, text(), app.title, app.ed!.doc.textContent, app.readOnly, app.unsent, app.hasUnsavedEdits, app.toasts.length])
    .toEqual(['kept', '', '', '', true, false, false, 0]);
  expect(events.at(-2)).toContain('Mine. Shared words');
  expect(events.at(-1)).toBe('closed');
  expect(library).not.toHaveBeenCalled();
  // Asking again changes nothing while access is gone. When it returns, the document opens and drafts are looked for.
  load.mockResolvedValueOnce(null);
  await app.reopen(app.docId);
  expect([app.withdrawn, text(), library.mock.calls.length]).toEqual(['kept', '', 0]);
  pull.mockResolvedValue({ steps: [], clientIDs: [], version: 0, role: 'editor' });
  await app.reopen(app.docId);
  await vi.advanceTimersByTimeAsync(0);
  expect([app.withdrawn, text(), app.readOnly, events.at(-1)]).toEqual(['', 'Shared words', false, 'searched']);
  // The draft of that visit was never dropped.
  expect(events.slice(events.findIndex(event => event.includes('Mine. ')), events.indexOf('closed') + 1)).not.toContain('dropped');
});

it('also clears it without unsent edits, and when only a new name was refused', async () => {
  const quiet = await open();
  quiet.pull.mockRejectedValue(failure(403, 'ACCESS_DENIED'));
  await vi.advanceTimersByTimeAsync(10_000);
  expect([quiet.app.withdrawn, quiet.text()]).toEqual(['nothing unsent', '']);
  const renamed = await open();
  renamed.app.rename('Secret plan');
  await vi.advanceTimersByTimeAsync(1000);
  expect([renamed.app.withdrawn, renamed.app.unsent]).toEqual(['', false]);
  renamed.pull.mockRejectedValue(missing);
  await vi.advanceTimersByTimeAsync(10_000);
  expect([renamed.app.withdrawn, renamed.text(), renamed.app.title]).toEqual(['kept', '', '']);
});

it.each([
  ['a single refusal', [missing]],
  ['two refusals', [missing, failure(403, 'ACCESS_DENIED')]],
  ['refusals with a disturbance between them', [missing, missing, failure(503), missing, missing]],
  ['refusals of a proxy', Array(20).fill(failure(404)).concat(Array(20).fill(failure(403, 'BLOCKED')))],
  ['a service that is away', Array(40).fill(failure(503, 'DOCUMENTS_UNAVAILABLE'))],
])('keeps the document and its edits after %s', async (_, answers) => {
  const { app, pull, type, text, library } = await open();
  type('Mine. ');
  for (const answer of answers) pull.mockRejectedValueOnce(answer);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect([app.withdrawn, text(), app.unsent, library.mock.calls.length]).toEqual(['', 'Mine. Shared words', false, 0]);
});

it('keeps the page and the download for a member who may still read', async () => {
  const { app, pull, type, text } = await open();
  type('Mine. ');
  pull.mockResolvedValue({ steps: [], clientIDs: [], version: 0, role: 'viewer' });
  await vi.advanceTimersByTimeAsync(3000);
  expect([app.withdrawn, text(), app.unsent, app.toasts[0].action?.label]).toEqual(['', 'Mine. Shared words', true, 'Download a copy']);
});

it('says what happened and what became of the unsent changes', async () => {
  const say = async (draftFails: boolean) => {
    const { app, pull, type } = await open({}, draftFails);
    type('Mine. ');
    pull.mockRejectedValue(missing);
    await vi.advanceTimersByTimeAsync(10_000);
    page = mount(Withdrawn, { target: document.body, props: { app } });
    flushSync();
    const { textContent } = document.querySelector('[role="alert"]')!;
    const buttons = [...document.querySelectorAll('button')].map(button => button.textContent);
    expect(document.activeElement?.tagName).toBe('H1');
    await unmount(page);
    page = undefined;
    expect(buttons).toEqual(['Check again', 'Return to Documents']);
    return textContent;
  };
  expect(await say(false)).toMatch(/no longer have access.*unsent changes are kept on this device/s);
  expect(await say(true)).toMatch(/no longer have access.*could not be kept/s);
});
