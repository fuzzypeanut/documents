import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { NodeSelection, TextSelection } from 'prosemirror-state';
import { ContentError, type Content, type ContentProblem } from '../../../sdk-typescript/src/content';
import { EditorController } from '../../src/engine/editor';
import { ContentSources } from '../../../sdk-typescript/src/content-sources';
import { insertContent } from '../../src/engine/commands';
import { ContentView } from '../../src/engine/contentView';
import { CONTENT_NODE, MAX_CONTENTS, type InsertedContent } from '../../src/model/content';
import ContentDialog from '../../src/ui/dialogs/ContentDialog.svelte';
import { docFromJSON, docToJSON } from '../../src/model/document';
import { nativeFormat } from '../../src/integration/local/formats';
import { AppState, type ContentRequest } from '../../src/state/app.svelte';
import { S, doc, p } from './helpers';

const answer = (text: string, changes = {}): Content => ({ kind: 'table', name: 'Costs, A1', alt: 'Costs', takenAt: '2026-12-30T10:00:00.000Z', outdated: false,
  table: { columns: 1, rows: [[{ text }]] }, ...changes } as Content);
const live: InsertedContent = { interface: 'fp.content.provider', major: 1, provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', live: true,
  alt: 'Our costs', width: null, name: null, takenAt: null, outdated: false, table: null, picture: null };

let editor: EditorController | undefined, dialog: object | undefined;
// jsdom has no layout.
Object.assign(Range.prototype, { getClientRects: () => [new DOMRect()], getBoundingClientRect: () => new DOMRect() });
beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }); });
afterEach(async () => {
  if (dialog) await unmount(dialog);
  editor?.destroy();
  editor = dialog = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function open(content = doc(p('Hello')), changes = {}) {
  const host = {
    providers: vi.fn(async () => [{ pluginId: 'org.example.sheets', name: 'Sheets' }]),
    read: vi.fn(async () => answer('5')),
    pick: vi.fn(async (): Promise<{ reference: string; name: string; live: boolean } | null> => ({ reference: 'a-1', name: 'Costs, A1', live: true })),
    open: vi.fn(async () => true),
    ...changes,
  };
  const app = new AppState({ content: host, formats: [] } as never);
  const place = document.body.appendChild(document.createElement('div'));
  editor = new EditorController(place, { doc: content, onTransaction: () => { app.ed = editor!.state; }, contents: app.contents, onContentAction: app.contentAction } as never);
  app.editor = editor;
  app.ed = editor.state;
  const request = () => app.dialog?.data?.request as ContentRequest | undefined;
  const element = () => { let found: InsertedContent | undefined; editor!.state.doc.descendants((node) => { if (node.type.name === CONTENT_NODE) found = node.attrs as InsertedContent; }); return found; };
  const select = () => { editor!.state.doc.descendants((node, pos) => { if (node.type.name === CONTENT_NODE) editor!.view.dispatch(editor!.state.tr.setSelection(NodeSelection.create(editor!.state.doc, pos))); }); };
  return { app, host, request, element, select };
}
const sheets = { pluginId: 'org.example.sheets', name: 'Sheets' } as never;

it('inserts a fixed copy where the member was, after others have edited', async () => {
  const { app, request, element } = open(doc(p('Hello'), p('Bye')));
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 6)));
  await app.insertFrom(sheets);
  expect(element()).toBeUndefined();
  editor!.view.dispatch(editor!.state.tr.insertText('Others. ', 1));
  request()!.submit({ live: false, alt: 'Costs', width: null });
  expect(element()).toMatchObject({ live: false, name: 'Costs, A1', provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', alt: 'Costs' });
  expect(editor!.state.doc.child(0).textContent).toBe('Others. Hello');
  expect(editor!.state.doc.child(1).type.name).toBe(CONTENT_NODE);
  expect(editor!.state.selection.$from.parent).toBe(editor!.state.doc.child(2));
});

it('never replaces what is selected, what others wrote there, or an element before it', async () => {
  const { app, request } = open(doc(p('Hello world')));
  const insert = async () => { await app.insertFrom(sheets); return () => request()!.submit({ live: false, alt: 'Costs', width: null }); };
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 1, 6)));
  const submit = await insert();
  editor!.view.dispatch(editor!.state.tr.insertText(' dear', 4));
  submit();
  const shown = () => editor!.state.doc.content.content.map((node) => node.type.name === CONTENT_NODE ? '#' : node.textContent);
  expect(shown()).toEqual(['Hel dearlo', '#', ' world']);
  (await insert())();
  expect(shown()).toEqual(['Hel dearlo', '#', '#', ' world']);
  editor!.view.dispatch(editor!.state.tr.insertText('typed'));
  expect(shown()).toEqual(['Hel dearlo', '#', '#', 'typed world']);
  // Also after a selected element, and at the end.
  editor!.view.dispatch(editor!.state.tr.setSelection(NodeSelection.create(editor!.state.doc, editor!.state.doc.child(0).nodeSize)));
  (await insert())();
  // The empty paragraph has the cursor.
  expect(shown()).toEqual(['Hel dearlo', '#', '#', '', '#', 'typed world']);
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.atEnd(editor!.state.doc)));
  (await insert())();
  editor!.view.dispatch(editor!.state.tr.insertText('after'));
  expect(shown()).toEqual(['Hel dearlo', '#', '#', '', '#', 'typed world', '#', 'after']);
  // Marks at the cursor do not go to the element.
  editor!.destroy();
  open(doc(p('First'), S.node('paragraph', null, [S.text('Hello world', [S.mark('bold')])])));
  editor!.run(insertContent({ ...live }, TextSelection.create(editor!.state.doc, 13)));
  editor!.view.dispatch(editor!.state.tr.insertText('typed'));
  expect(shown()).toEqual(['First', 'Hello', '#', 'typed world']);
  expect(editor!.state.doc.child(2).marks).toEqual([]);
});

it('stores no value of the source in a live element', async () => {
  const { app, request, element } = open();
  await app.insertFrom(sheets);
  request()!.submit({ live: true, alt: 'Our costs', width: null });
  expect(element()).toEqual(live);
});

it('inserts nothing without a choice, an answer or a document that can change', async () => {
  for (const [changes, told] of [[{ pick: async () => null }, 0], [{ pick: async () => { throw new Error('x'); } }, 1],
    [{ read: async () => { throw new ContentError('UNAVAILABLE'); } }, 1]] as const) {
    const { app, request, element } = open(undefined, changes);
    await app.insertFrom(sheets);
    expect([request(), element(), app.toasts.length]).toEqual([undefined, undefined, told]);
    editor!.destroy();
  }
  const { app, request, element } = open();
  await app.insertFrom(sheets);
  editor!.setDocument(doc(p('Another document')));
  request()!.submit({ live: false, alt: 'Costs', width: null });
  expect([element(), app.toasts.length]).toEqual([undefined, 1]);
});

it('refreshes a copy as one change, and only after the member has agreed', async () => {
  const { app, host, request, element, select } = open();
  await app.insertFrom(sheets);
  request()!.submit({ live: false, alt: 'Mine', width: 200 });
  host.read.mockResolvedValue(answer('6', { takenAt: '2026-12-31T10:00:00.000Z' }));
  select();
  await app.refreshContent();
  expect(element()!.table!.rows[0][0].text).toBe('5');
  expect([request()!.mode, request()!.alt, request()!.width]).toEqual(['refresh', 'Mine', 200]);
  request()!.submit({ live: false, alt: 'Mine', width: 200 });
  expect(element()).toMatchObject({ takenAt: '2026-12-31T10:00:00.000Z', alt: 'Mine', width: 200, table: { rows: [[{ text: '6' }]] } });
  editor!.undo();
  expect(element()!.table!.rows[0][0].text).toBe('5');
  // Without access the old copy stays.
  host.read.mockRejectedValue(new ContentError('UNAVAILABLE'));
  select();
  await app.refreshContent();
  expect(element()!.table!.rows[0][0].text).toBe('5');
  expect(app.toasts.at(-1)!.text).toMatch(/do not have access/);
});

it('stops at 50 elements, also for pasted ones', async () => {
  const many = Array.from({ length: 50 }, () => S.node(CONTENT_NODE, { ...live }));
  const { app, request } = open(doc(p('a'), ...many));
  await app.insertFrom(sheets);
  request()!.submit({ live: false, alt: 'Costs', width: null });
  editor!.view.dispatch(editor!.state.tr.insert(0, S.node(CONTENT_NODE, { ...live })).setMeta('uiEvent', 'paste'));
  expect(editor!.state.doc.childCount).toBe(51);
  expect(app.toasts.length).toBe(1);
});

it('takes nothing back that goes over the limit, and a draft with too many elements still opens', async () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => S.node(CONTENT_NODE, i % 2 ? { ...live } : { ...live, alt: 'Costs', live: false, name: 'Costs, A1', takenAt: '2026-12-30T10:00:00.000Z', table: { columns: 1, rows: [[{ text: '5' }]] } }));
  open(doc(p('a'), ...many(30)));
  // One member deletes 30, others add 30, and the first one takes the deletion back.
  editor!.run((state, dispatch) => { dispatch!(state.tr.delete(3, state.doc.content.size)); return true; }, false);
  editor!.view.dispatch(editor!.state.tr.insert(editor!.state.doc.content.size, many(30)).setMeta('collab$', {}).setMeta('addToHistory', false));
  const { doc: before } = editor!.state;
  editor!.undo();
  expect(editor!.state.doc).toBe(before);
  expect(editor!.canUndo()).toBe(true);
  const draft = docToJSON(doc(p('a'), ...many(70)));
  expect(() => docFromJSON(draft)).toThrow();
  const file = await nativeFormat.export!({ title: 'Draft', doc: docFromJSON(draft, Infinity), comments: [] });
  const opened = await nativeFormat.import!(new File([await file.text()], 'Draft.fpdoc'), 'Draft.fpdoc');
  expect(opened.warnings).toHaveLength(1);
  const kinds = docFromJSON(opened.content).content.content.map((node) => node.type.name);
  expect([kinds.filter((kind) => kind === CONTENT_NODE).length, kinds.filter((kind) => kind === 'table').length, kinds.length]).toEqual([60, 5, 71]);
});

it('makes live content fixed only as a new choice', async () => {
  const { app, request, element, select } = open(doc(S.node(CONTENT_NODE, { ...live }), p('a')));
  select();
  await app.refreshContent();
  expect([request(), element()]).toEqual([undefined, live]);
  await app.refreshContent(true);
  expect(element()).toEqual(live);
  expect(request()!.mode).toBe('fix');
  request()!.submit({ live: false, alt: 'Our costs', width: null });
  expect(element()).toMatchObject({ live: false, name: 'Costs, A1', table: { rows: [[{ text: '5' }]] } });
});

it('opens the source only when everything is saved', async () => {
  const { app, host, select } = open(doc(S.node(CONTENT_NODE, { ...live }), p('a')));
  select();
  const saved = vi.spyOn(app, 'flushSave').mockResolvedValue(false);
  await app.openSource();
  expect(host.open).not.toHaveBeenCalled();
  saved.mockResolvedValue(true);
  await app.openSource();
  expect(host.open).toHaveBeenCalledWith('org.example.sheets', 'a-1');
  host.open.mockRejectedValueOnce(new DOMException('x', 'NotAllowedError'));
  await app.openSource();
  expect(app.toasts.at(-1)!.action!.label).toBe('Open');
});

it('shows live content only to a reader with access, and says why not', async () => {
  const problems: [ContentProblem, RegExp][] = [['UNAVAILABLE', /do not have access/], ['NOT_CURRENT', /not available yet/], ['TOO_LARGE', /too large/], ['FAILED', /could not be loaded/]];
  const read = vi.fn(async (): Promise<Content> => answer('Secret'));
  const sources = new ContentSources({ providers: async () => [sheets], read, pick: async () => null, open: async () => false });
  const view = new ContentView(S.node(CONTENT_NODE, { ...live }), sources, () => {});
  expect(view.dom.textContent).toBe('Live content from Sheets. Loading…');
  await vi.waitFor(() => expect(view.dom.querySelector('td')?.textContent).toBe('Secret'));
  expect(view.dom.getAttribute('aria-label')).toBe('Live table from Sheets: Costs, A1');
  for (const [problem, text] of problems) {
    read.mockRejectedValueOnce(new ContentError(problem));
    await sources.refresh(live);
    expect(view.dom.textContent).toMatch(text);
    expect(view.dom.outerHTML).not.toMatch(/Secret|Costs, A1/);
  }
  view.destroy();
});

it('gives readers buttons that need no selection, and returns to the text after a failure', async () => {
  const { app, host } = open(doc(p('a'), S.node(CONTENT_NODE, { ...live })));
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.fp-content-actions button')].find((one) => one.textContent === name)!;
  await vi.waitFor(() => expect(document.querySelector('.fp-content')!.getAttribute('aria-busy')).toBe('false'));
  host.read.mockResolvedValue(answer('7'));
  button('Refresh').click();
  await vi.waitFor(() => expect(document.querySelector('.fp-content td')!.textContent).toBe('7'));
  vi.spyOn(app, 'flushSave').mockResolvedValue(true);
  button('Open in Sheets').click();
  await vi.waitFor(() => expect(host.open).toHaveBeenCalledWith('org.example.sheets', 'a-1'));
  const focus = vi.spyOn(editor!, 'focus');
  host.pick.mockRejectedValue(new Error('x'));
  (document.activeElement as HTMLElement).blur();
  await app.insertFrom(sheets);
  await vi.waitFor(() => expect(focus).toHaveBeenCalled());
});

it('keeps a recovered draft until the member accepts that live content over the limit loses its source', async () => {
  const many = docToJSON(doc(p('a'), ...Array.from({ length: MAX_CONTENTS + 1 }, () => S.node(CONTENT_NODE, { ...live })), p('b')));
  const { app } = open();
  const state = app as any;
  const discard = vi.fn(async () => {}), save = vi.fn(async (_: { content: unknown }) => 'copy');
  vi.spyOn(app, 'flushSave').mockResolvedValue(true);
  state.role = 'owner';
  state.services.user = { id: 'ana' };
  state.services.documents = { save };
  const recover = async (content: unknown) => {
    app.recoveredDraft = { title: 'Plan', content, discard } as never;
    app.offerDraftRecovery();
    const first = app.dialog!;
    app.dialog = null;
    (first.data as any).onConfirm();
  };
  await recover(many);
  await vi.waitFor(() => expect(app.dialog?.data?.message).toMatch(/Live content among them becomes its description.*Download it/));
  expect([save.mock.calls.length, discard.mock.calls.length, app.recoveredDraft?.title]).toEqual([0, 0, 'Plan']);
  (app.dialog!.data as any).onConfirm();
  await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
  expect(JSON.stringify(save.mock.calls[0][0].content).split(CONTENT_NODE).length - 1).toBe(MAX_CONTENTS);
  app.dialog = null;
  // Nothing to say for a draft within the limit.
  await recover(docToJSON(doc(p('a'), S.node(CONTENT_NODE, { ...live }))));
  await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(2));
  expect(app.dialog).toBeNull();
});

it('keeps the place of the readers\' buttons when the source is gone', async () => {
  const sources = new ContentSources({ providers: async () => [], read: async () => answer('x'), pick: async () => null, open: async () => false });
  const view = new ContentView(S.node(CONTENT_NODE, { ...live }), sources, () => {}, () => {});
  document.body.append(view.dom);
  view.dom.querySelector('button')!.focus();
  await vi.waitFor(() => expect([...view.dom.querySelectorAll('button')].map((one) => [one.hidden, one.className])).toEqual([[false, 'is-gone'], [false, 'is-gone']]));
  expect(document.activeElement).toBe(view.dom);
  view.destroy();
  view.dom.remove();
});

it('keeps a fixed copy readable when its source is gone', async () => {
  const sources = new ContentSources({ providers: async () => [], read: async () => answer('x'), pick: async () => null, open: async () => false });
  const fixed = { ...live, live: false, name: 'Costs, A1', takenAt: '2026-12-30T10:00:00.000Z', table: { columns: 1, rows: [[{ text: '<b>5</b>' }]] } };
  const view = new ContentView(S.node(CONTENT_NODE, fixed), sources, () => {});
  await vi.waitFor(() => expect(view.dom.textContent).toMatch(/The source is not available/));
  expect(view.dom.querySelector('td')!.textContent).toBe('<b>5</b>');
  view.destroy();
  const gone = new ContentView(S.node(CONTENT_NODE, { ...live }), sources, () => {});
  await vi.waitFor(() => expect(gone.dom.textContent).toBe('Live content from Sheets. The source is not available.'));
  gone.destroy();
});

it('asks for a description, chooses the fixed copy first and says who can read it', async () => {
  const submit = vi.fn(), cancel = vi.fn(), onclose = vi.fn();
  dialog = mount(ContentDialog, { target: document.body, props: { onclose, request: { mode: 'insert', source: 'Sheets', content: answer('5'), live: true, alt: 'Costs', width: null, submit, cancel } } });
  flushSync();
  const button = (name: string) => [...document.querySelectorAll('button')].find((one) => one.textContent === name)!;
  const [fixed, chosen] = document.querySelectorAll<HTMLInputElement>('input[type=radio]');
  expect(fixed.checked).toBe(true);
  expect(document.body.textContent).toMatch(/Everybody who can read this document sees this content/);
  // A screen reader reads it with the dialog, with the button, and again when the choice changes.
  const who = document.getElementById(document.querySelector('[role=dialog]')!.getAttribute('aria-describedby')!)!;
  expect([who.textContent!.includes('Everybody who can read this document'), who.getAttribute('aria-live'), button('Insert').getAttribute('aria-describedby')]).toEqual([true, 'polite', who.id]);
  chosen.click();
  flushSync();
  expect(who.textContent).toMatch(/only with access to the source/);
  // The provider's description is not taken over for people without access.
  button('Insert').click();
  flushSync();
  expect([submit.mock.calls.length, document.querySelector('[role=alert]')!.textContent]).toEqual([0, 'Enter a description.']);
  fixed.click();
  flushSync();
  button('Insert').click();
  expect(submit).toHaveBeenCalledWith({ live: false, alt: 'Costs', width: null });
  expect([cancel.mock.calls.length, onclose.mock.calls.length]).toEqual([0, 1]);
});
