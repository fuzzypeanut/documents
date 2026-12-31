import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NodeSelection, TextSelection } from 'prosemirror-state';
import { GapCursor } from 'prosemirror-gapcursor';
import { CellSelection } from 'prosemirror-tables';
import { AppState } from '../../src/state/app.svelte';
import type { Node as PMNode } from 'prosemirror-model';
import { CONTENT_NODE } from '../../src/model/content';
import { schema } from '../../src/model/schema';
import { doc, p, posOf } from './helpers';

const PNG = 'data:image/png;base64,' + btoa('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x0a\0\0\0\x0a');
/** The pictures that wait for the worker. */
let workers: { asked: { id: number }[]; ended: boolean; answer(): void }[] = [];
let app: AppState, mount: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ClipboardEvent', class extends Event { clipboardData = null; });
  // jsdom has no layout, and scrolling to the cursor asks for it.
  Object.assign(Range.prototype, { getClientRects: () => [new DOMRect()], getBoundingClientRect: () => new DOMRect() });
  workers = [];
  vi.stubGlobal('Worker', class {
    asked: { id: number }[] = [];
    ended = false;
    onmessage = (_event: unknown) => {};
    constructor() { workers.push(this); }
    postMessage(message: { id: number }) { this.asked.push(message); }
    terminate() { this.ended = true; }
    answer() { this.onmessage({ data: { id: this.asked.shift()!.id, picture: { src: PNG, width: 10, height: 10, across: 10 } } }); }
  });
  app = new AppState({ native: true, user: { id: 'ana', name: 'You' }, formats: [], documents: {}, revisions: {} } as never);
  document.body.append(mount = document.createElement('div'));
  app.attachEditor(mount, [], () => {});
  app.editor!.setDocument(doc(p('first text'), p('second text')));
});
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(11_000);
  app.editor!.destroy();
  mount.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const photo = (name = 'photo') => new File(['x'], name + '.jpg', { type: 'image/jpeg' });
const text = () => app.editor!.state.doc.textBetween(0, app.editor!.state.doc.content.size, '|', '*');
const cursor = (at: string) => { const { view, state } = app.editor!; view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, posOf(state.doc, at)))); };
const type = (typed: string) => { const { view, state } = app.editor!; view.dispatch(state.tr.insertText(typed)); };
const paste = () => app.editor!.view.pasteHTML('<p>a<img src="data:image/jpeg;base64,QUJD">b</p>');
const said = () => app.toasts.map(toast => toast.text).join();
const settle = () => vi.advanceTimersByTimeAsync(0);
const ways = [
  ['inserted', (): unknown => app.insertImageFiles([photo()], null), '*'],
  ['dropped', (): unknown => app.insertImageFiles([photo()], posOf(app.editor!.state.doc, 'text')), '*'],
  ['pasted', paste, 'a*b'],
] as const;

it.each(ways)('puts a picture that was %s where the member wanted it, and leaves the cursor of a member who went on', async (way, start, put) => {
  cursor('text');
  start();
  await settle();
  cursor('first');
  type('NEW ');
  cursor('second');
  type('more ');
  workers[0].answer();
  await settle();
  expect([way, text()]).toEqual([way, 'NEW first ' + put + 'text|more second text']);
  type('and ');
  expect(text()).toBe('NEW first ' + put + 'text|more and second text');
  expect(said()).toBe('');
});

const select = (word: string) => {
  const { view, state } = app.editor!, at = posOf(state.doc, word);
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, at, at + word.length)));
};
const finish = async (count = 1) => { for (let i = 0; i < count; i++) { workers[0].answer(); await settle(); } };
const selected = ways.filter(([way]) => way !== 'dropped');

it.each(selected)('replaces the selected word with a picture that was %s', async (_way, start, put) => {
  select('text');
  start();
  await settle();
  cursor('second');
  type('more ');
  await finish();
  expect(text()).toBe('first ' + put + '|more second text');
});

it.each(selected)('keeps what the member typed over the selected word while a picture was %s', async (_way, start, put) => {
  select('text');
  start();
  await settle();
  type('NEW');
  type(' TEXT');
  await finish();
  expect(text()).toBe('first NEW TEXT' + put + '|second text');
  type('!');
  expect(text()).toBe('first NEW TEXT' + put + '!|second text');
});

it.each(selected)('keeps what another member wrote into the selected word while a picture was %s', async (_way, start, put) => {
  select('text');
  start();
  await settle();
  const { view, state } = app.editor!;
  view.dispatch(state.tr.insertText('OTHER', posOf(state.doc, 'text') + 2).setMeta('collab$', {}));
  await finish();
  expect(text()).toBe('first teOTHERxt' + put + '|second text');
});

it.each([['a word', () => select('text')], ['a picture', () => {
  const { view, state } = app.editor!, at = posOf(state.doc, 'text');
  view.dispatch(state.tr.replaceWith(at, at + 4, schema.node('image', { src: PNG, alt: 'old' })));
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at)));
}]])('puts several files in their order in the place of %s', async (_what, choose) => {
  choose();
  void app.insertImageFiles([photo('one'), photo('two'), photo('three')], null);
  await settle();
  await finish(3);
  const names: string[] = [];
  app.editor!.state.doc.descendants(node => { if (node.type.name === 'image') names.push(node.attrs.alt); });
  expect([text(), names]).toEqual(['first ***|second text', ['one', 'two', 'three']]);
});

it('keeps what was written into selected cells while a picture was pasted', async () => {
  const cell = (words: string) => schema.node('table_cell', null, [p(words)]);
  const start = async () => {
    app.editor!.setDocument(doc(schema.node('table', null, [schema.node('table_row', null, [cell('one'), cell('two')])]), p('end')));
    const { view, state } = app.editor!;
    view.dispatch(state.tr.setSelection(CellSelection.create(state.doc, posOf(state.doc, 'one') - 2, posOf(state.doc, 'two') - 2)));
    paste();
    await settle();
  };
  await start();
  cursor('two');
  type('NEW ');
  await finish();
  for (const part of ['one', 'NEW two', '*', 'end']) expect(text()).toContain(part);
  // Cells that nobody changed get the pasted content, as with every other paste.
  await start();
  await finish();
  expect(text()).toContain('*');
  expect(text()).not.toContain('one');
});

const element = (words: string) => schema.node(CONTENT_NODE, { provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', live: false, alt: 'Costs', name: 'Costs',
  takenAt: '2026-12-30T10:00:00.000Z', table: { columns: 1, rows: [[{ text: words }]] } });
const cell = (...content: PMNode[]) => schema.node('table_cell', null, content);
const table = (...cells: PMNode[]) => schema.node('table', null, [schema.node('table_row', null, cells)]);
/** The blocks of the document in short: `#5` is the inserted element with the value 5. */
const blocks = (node: PMNode = app.editor!.state.doc): unknown[] => node.content.content.map(one => one.type.name === CONTENT_NODE ? '#' + one.attrs.table.rows[0][0].text
  : one.isTextblock ? one.textBetween(0, one.content.size, '', '*') : blocks(one));
const elementAt = () => { let at = -1; app.editor!.state.doc.descendants((node, pos) => { if (node.type.name === CONTENT_NODE) at = pos; }); return at; };

const around: [string, () => PMNode][] = [
  ['between text', () => doc(p('before'), element('5'), p('after'))],
  ['the only block of the document', () => doc(element('5'))],
  ['the only block of a cell', () => doc(table(cell(p('left')), cell(element('5')), cell(p('right'))), p('end'))],
];
it.each(selected.flatMap(([way, start]) => around.map(([where, content]) => [where, way, start, content] as const)))(
  'keeps an inserted element, %s, that was selected and changed while a picture was %s', async (where, _way, start, content) => {
  app.editor!.setDocument(content());
  const { view } = app.editor!, at = elementAt();
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at)));
  start();
  await settle();
  view.dispatch(view.state.tr.setNodeMarkup(at, undefined, element('6').attrs).setMeta('collab$', {}));
  await finish();
  const all = JSON.stringify(blocks());
  expect(all).toContain('"#6"');
  expect(all).toContain('*');
  // Nothing goes into a cell nearby.
  if (where.endsWith('cell')) for (const words of ['["left"]', '["right"]', '"end"']) expect(all).toContain(words);
  view.state.doc.check();
});

it.each(selected)('replaces a selected inserted element that nobody changed with a picture that was %s', async (_way, start) => {
  app.editor!.setDocument(doc(p('before'), element('5'), p('after')));
  const { view } = app.editor!;
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, elementAt())));
  start();
  await settle();
  await finish();
  expect(elementAt()).toBe(-1);
  expect(text()).toContain('*');
});

it.each([['an inserted element', () => element('5')], ['a line', () => schema.node('horizontal_rule')]])('does not replace %s on which a picture is dropped', async (_what, block) => {
  app.editor!.setDocument(doc(p('before'), block(), p('after')));
  void app.insertImageFiles([photo()], 'before'.length + 2);
  await settle();
  await finish();
  expect(app.editor!.state.doc.content.content.some(node => node.type === block().type)).toBe(true);
  expect(text()).toContain('*');
});

it.each(ways)('never puts a picture that was %s into another document', async (_way, start) => {
  cursor('text');
  start();
  await settle();
  app.editor!.setDocument(doc(p('another first text')));
  workers[0].answer();
  await settle();
  expect(text()).toBe('another first text');
  expect(said()).toContain('was not inserted');
});

it.each(ways)('does not put in a picture that was %s when the member may no longer edit', async (_way, start) => {
  cursor('text');
  start();
  await settle();
  app.role = 'viewer';
  workers[0].answer();
  await settle();
  expect(text()).toBe('first text|second text');
  expect(said()).toContain('was not inserted');
});

it('ends a worker that does not answer within a minute, and the next picture gets a new one', async () => {
  vi.stubGlobal('createImageBitmap', async () => { throw new Error('damaged'); });
  cursor('text');
  const first = app.insertImageFiles([photo()], null);
  await vi.advanceTimersByTimeAsync(59_000);
  expect([workers.length, workers[0].ended, said()]).toEqual([1, false, '']);
  await vi.advanceTimersByTimeAsync(1000);
  await first;
  // The page has tried it itself.
  expect(workers[0].ended).toBe(true);
  expect(said()).toContain('could not be read');
  void app.insertImageFiles([photo()], null);
  await settle();
  workers[1].answer();
  await settle();
  expect(text()).toBe('first *text|second text');
});

it('keeps an inserted element when another one is pasted next to it', () => {
  const { editor } = app;
  const put = (reference: string) => editor!.view.pasteHTML(`<div data-fp-content='${JSON.stringify({ ...element('Costs').attrs, reference })}'></div>`);
  const found = () => { const all: string[] = []; editor!.state.doc.descendants(node => { if (node.type.name === CONTENT_NODE) all.push(node.attrs.reference); }); return all.join(); };
  editor!.setDocument(doc(p('text'), p('')));
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.atEnd(editor!.state.doc)));
  put('a');
  put('b');
  expect(found()).toBe('a,b');
  // Between the two.
  const { view, state } = editor!;
  view.dispatch(state.tr.setSelection(new GapCursor(state.doc.resolve(state.doc.content.size - 1))));
  put('c');
  put('d');
  expect(found()).toBe('a,c,d,b');
  // The member goes on writing behind it.
  type('on');
  expect(text()).toMatch(/on/);
  expect(found()).toBe('a,c,d,b');
  // What the member has selected is still replaced.
  editor!.view.dispatch(editor!.state.tr.setSelection(NodeSelection.create(editor!.state.doc, editor!.state.doc.content.size - 1)));
  put('e');
  expect(found()).toBe('a,c,d,e');
  while (editor!.canUndo()) editor!.undo();
  expect(found()).toBe('');
});

it.each(['horizontal_rule', 'page_break'])('keeps a %s that follows what is pasted, and one that was pasted', (name) => {
  const { editor } = app, line = () => schema.node(name);
  const names = () => editor!.state.doc.content.content.map(node => node.type.name);
  const put = (html: string) => editor!.view.pasteHTML(html);
  const inserted = `<div data-fp-content='${JSON.stringify(element('Costs').attrs)}'></div>`;
  editor!.setDocument(doc(p('text'), element('Costs'), line()));
  const { view, state } = editor!;
  view.dispatch(state.tr.setSelection(new GapCursor(state.doc.resolve(state.doc.content.size - 1))));
  put(inserted);
  put(inserted);
  expect(names()).toEqual(['paragraph', CONTENT_NODE, CONTENT_NODE, CONTENT_NODE, name]);
  put('<hr>');
  put(inserted);
  expect(names()).toEqual(['paragraph', CONTENT_NODE, CONTENT_NODE, CONTENT_NODE, 'horizontal_rule', CONTENT_NODE, name]);
});
