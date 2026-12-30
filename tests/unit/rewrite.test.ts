import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AllSelection, EditorState, TextSelection } from 'prosemirror-state';
import { collab, receiveTransaction } from 'prosemirror-collab';
import { ReplaceStep } from 'prosemirror-transform';
import { Fragment, Slice } from 'prosemirror-model';
import { execute, isEnabled, isOffered } from '../../src/commands/registry';
import { EditorController } from '../../src/engine/editor';
import { decideChanges, pendingChanges, reviewTransaction } from '../../src/engine/review';
import { keptPassage, passageText, selectedPassage } from '../../src/engine/rewrite';
import { rewriter as nativeRewriter } from '../../src/integration/native/rewriter';
import { docToJSON } from '../../src/model/document';
import { AppState } from '../../src/state/app.svelte';
import { S, doc, p, posOf, stateOf } from './helpers';

let editor: EditorController | undefined;
// jsdom has no layout.
Object.assign(Range.prototype, { getClientRects: () => [new DOMRect()], getBoundingClientRect: () => new DOMRect() });
beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }); });
afterEach(() => {
  editor?.destroy();
  editor = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const bold = S.marks.bold.create(), italic = S.marks.italic.create();
const settled = () => new Promise((done) => setTimeout(done));

/** An editor with the word or words selected, and a window that answers when the test says so. */
async function open(content = doc(p('One two three.'), p('Four')), selected = 'two', changes = {}) {
  let answer!: (text: string | null) => void, fail!: (error: Error) => void;
  const rewriter = {
    available: vi.fn(async () => true),
    rewrite: vi.fn((_text: string) => new Promise<string | null>((resolve, reject) => { answer = resolve; fail = reject; })),
    ...changes,
  };
  const app = new AppState({ rewriter, formats: [], documents: {}, user: { id: 'me' } } as never);
  await settled();
  editor = new EditorController(document.body.appendChild(document.createElement('div')), {
    doc: content, onTransaction: () => { app.ed = editor!.state; }, editable: () => !app.readOnly,
    reviewTransaction: (state, tr) => reviewTransaction(state, tr, app.mode, 'me'),
  });
  app.editor = editor;
  const from = posOf(content, selected);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(content, from, from + selected.length)));
  const text = () => editor!.state.doc.content.content.map((node) => node.textContent);
  const others = (change: (tr: EditorState['tr']) => EditorState['tr']) => editor!.view.dispatch(change(editor!.state.tr).setMeta('addToHistory', false).setMeta('collab$', {}));
  return { app, rewriter, text, others, answer: async (text: string | null) => { answer(text); await settled(); }, fail: async () => { fail(new Error('no')); await settled(); } };
}

it('shows no command without such an application', async () => {
  const { app } = await open(undefined, 'two', { available: vi.fn(async () => false) });
  expect(isOffered(app, 'tools.rewrite')).toBe(false);
  expect(execute(app, 'tools.rewrite')).toBe(false);
  const without = new AppState({ formats: [] } as never);
  await settled();
  expect(isOffered(without, 'tools.rewrite')).toBe(false);
});

it('replaces the selection in one step that Undo takes back', async () => {
  const { app, rewriter, text, answer } = await open();
  expect(isOffered(app, 'tools.rewrite')).toBe(true);
  execute(app, 'tools.rewrite');
  expect(rewriter.rewrite).toHaveBeenCalledWith('two');
  await answer('2');
  expect(text()).toEqual(['One 2 three.', 'Four']);
  expect(app.rewritten).toBeNull();
  expect(app.toasts).toEqual([]);
  editor!.undo();
  expect(text()).toEqual(['One two three.', 'Four']);
  editor!.redo();
  expect(text()).toEqual(['One 2 three.', 'Four']);
});

it('changes nothing after Cancel, an error, an empty answer or the same text', async () => {
  const { app, rewriter, answer, fail } = await open();
  const before = editor!.state.doc;
  for (const nothing of [null, '', ' \n ', 'two', ' two\n']) { void app.rewrite(); await answer(nothing); }
  void app.rewrite();
  await fail();
  expect(editor!.state.doc).toBe(before);
  expect(app.rewritten).toBeNull();
  expect(app.toasts.map((toast) => toast.text)).toEqual(['The text could not be rewritten. Nothing was changed.']);
  expect(rewriter.available).toHaveBeenCalledTimes(2);
});

it('is disabled without a selection and while the document cannot be edited', async () => {
  const { app } = await open();
  expect(isEnabled(app, 'tools.rewrite')).toBe(true);
  app.mode = 'viewing';
  expect(isEnabled(app, 'tools.rewrite')).toBe(false);
  app.mode = 'editing';
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 1)));
  expect(isEnabled(app, 'tools.rewrite')).toBe(false);
});

it('finds the passage after others have edited around it', async () => {
  const { app, text, others, answer } = await open();
  void app.rewrite();
  others((tr) => tr.insertText('Zero. ', 1));
  others((tr) => tr.insertText('!', posOf(tr.doc, 'two') + 3));
  others((tr) => tr.insertText('?', posOf(tr.doc, 'two')));
  await answer('2');
  expect(text()).toEqual(['Zero. One ?2! three.', 'Four']);
  expect(app.rewritten).toBeNull();
});

it.each<[string, (tr: EditorState['tr']) => EditorState['tr']]>([
  ['changed a letter', (tr) => tr.insertText('w', 6)],
  ['deleted it', (tr) => tr.delete(5, 8)],
  ['deleted the paragraph', (tr) => tr.delete(0, tr.doc.child(0).nodeSize)],
  ['wrote something else there', (tr) => tr.replaceWith(5, 8, S.text('too'))],
  ['split it', (tr) => tr.split(6)],
  ['formatted a part', (tr) => tr.addMark(5, 7, bold)],
])('replaces nothing and keeps the answer when somebody %s', async (_name, change) => {
  const { app, others, answer } = await open();
  void app.rewrite();
  others(change);
  const { doc } = editor!.state;
  await answer('2');
  expect(editor!.state.doc).toBe(doc);
  expect(app.rewritten).toEqual({ text: '2', reason: 'Somebody changed the passage in the meantime.' });
});

it('keeps the answer when editing has ended, and shows nothing when access has ended', async () => {
  const { app, text, answer } = await open();
  void app.rewrite();
  app.role = 'viewer';
  await answer('2');
  expect(app.rewritten).toEqual({ text: '2', reason: 'You can no longer edit this document.' });
  app.rewritten = null;
  app.role = 'editor';
  void app.rewrite();
  app.withdrawn = 'nothing unsent';
  await answer('2');
  expect(app.rewritten).toBeNull();
  expect(text()[0]).toBe('One two three.');
});

it.each([
  ['the same document again', 'one', false, 'The document was loaded again in the meantime.', undefined],
  ['another document', 'two', false, undefined, 'The text was not replaced, because another document is open now.'],
  ['the document after access had ended', 'one', true, undefined, 'The text was not replaced, because access to the document had ended in the meantime.'],
])('shows the answer only beside its own document: %s', async (_name, id, ended, reason, toast) => {
  const stored = (id: string) => ({ id, title: 'x', content: docToJSON(doc(p('One two three.'))), createdAt: 1, updatedAt: 1, formatVersion: 1 });
  const { app, text, answer } = await open(undefined, 'two', {});
  const load = (id: string) => (app as unknown as { load(stored: unknown, comments: unknown[]): Promise<void> }).load(stored(id), []);
  await load('one');
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 5, 8)));
  void app.rewrite();
  if (ended) (app as unknown as { withdraw(): void }).withdraw();
  await load(id);
  await answer('2');
  expect(text()).toEqual(['One two three.']);
  expect(app.rewritten).toEqual(reason ? { text: '2', reason } : null);
  expect(app.toasts.map((one) => one.text)).toEqual(toast ? [toast] : []);
  // Nor when it was shown before.
  await load('three');
  expect(app.rewritten).toBeNull();
});

it('makes a suggestion in suggesting mode, which can be rejected, accepted or undone', async () => {
  const { app, answer } = await open(doc(S.node('paragraph', null, [S.text('One '), S.text('two', [bold]), S.text(' three.')])));
  app.mode = 'suggesting';
  // Typed just before.
  editor!.view.dispatch(editor!.state.tr.insertText('!', editor!.state.doc.content.size - 1));
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 5, 8)));
  void app.rewrite();
  await answer('2');
  const changes = pendingChanges(editor!.state.doc);
  expect(changes.map(({ change }) => [change.kind, change.actor])).toEqual([['deletion', 'me'], ['insertion', 'me'], ['insertion', 'me']]);
  const decided = (accept: boolean) => decideChanges(editor!.state, accept)!.doc.textContent;
  expect([decided(false), decided(true)]).toEqual(['One two three.', 'One 2 three.!']);
  editor!.undo();
  expect(editor!.state.doc.textContent).toBe('One two three.!');
  expect(pendingChanges(editor!.state.doc)).toHaveLength(1);
});

it('keeps the formatting that the whole passage had, says so, and treats markup as text', async () => {
  const { app, answer } = await open(doc(S.node('paragraph', null, [S.text('a '), S.text('b', [bold, italic]), S.text('oth', [italic]), S.text(' z')])), 'b');
  editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 3, 7)));
  void app.rewrite();
  await answer('<b>x</b>\n\n[y](https://example.org)');
  const node = editor!.state.doc.child(0).child(1);
  expect(node.text).toBe('<b>x</b> [y](https://example.org)');
  expect(node.marks.map((mark) => mark.type.name)).toEqual(['italic']);
  expect(app.toasts[0].text).toMatch('Formatting inside the replaced text was removed');
});

it('takes the text of one paragraph without the spaces around it', () => {
  const picture = S.node('image', { src: 'data:image/png;base64,AAAA' });
  const at = (content: ReturnType<typeof doc>, from: number, to: number) => selectedPassage(stateOf(content, from, to));
  expect(at(doc(p('One two  three')), 4, 10)).toEqual({ from: 5, to: 8, text: 'two', mixed: false });
  // A triple click can reach the start of the next paragraph.
  expect(at(doc(p('One'), p('Two')), 1, 6)).toEqual({ from: 1, to: 4, text: 'One', mixed: false });
  expect(at(doc(p('One'), p('Two')), 1, 7)).toMatch('within one paragraph');
  expect(at(doc(p('   ')), 1, 4)).toMatch('within one paragraph');
  expect(at(doc(p('a', picture, 'b')), 1, 4)).toMatch('without pictures and line breaks');
  expect(at(doc(p('a', S.node('hard_break'), 'b')), 1, 4)).toMatch('without pictures and line breaks');
  expect(at(doc(p('ä'.repeat(32_768))), 1, 32_769)).toMatchObject({ to: 32_769 });
  expect(at(doc(p('ä'.repeat(32_769))), 1, 32_770)).toMatch('too long');
  const pending = S.text('b', [S.marks.reviewChange.create({ id: 's1', actor: 'x', time: 1, kind: 'insertion' })]);
  expect(at(doc(p('a', pending)), 1, 3)).toMatch('Accept or reject');
  const all = stateOf(doc(p('One')));
  expect(selectedPassage(all.apply(all.tr.setSelection(new AllSelection(all.doc))))).toMatchObject({ from: 1, to: 4, text: 'One' });
});

it('makes one line of the answer', () => {
  expect(passageText(' a\r\n\r\nb\tc' + String.fromCharCode(0x2028) + 'd' + String.fromCharCode(0, 7, 0xd800) + ' ')).toBe('a b c d');
});

it('keeps the place of text that is not sent yet when an edit of another member arrives first', () => {
  let state = EditorState.create({ doc: doc(p('One three.')), plugins: [collab({ clientID: 'me' })] });
  state = state.apply(state.tr.insertText('two ', 5));
  const kept = keptPassage(state.doc, 5, 8);
  const tr = receiveTransaction(state, [new ReplaceStep(1, 1, new Slice(Fragment.from(S.text('Zero. ')), 0, 0))], ['other']);
  state = state.apply(tr);
  expect(state.doc.textContent).toBe('Zero. One two three.');
  expect(kept.map(tr.mapping).resolve(state.doc)).toEqual({ from: 11, to: 14 });
});

it('asks the Shell for the assistant that is offered now', async () => {
  const providers = vi.fn(async () => [{ pluginId: 'org.example.ai' }]);
  const show = vi.fn(async (): Promise<unknown> => ({ text: 'new' }));
  expect(nativeRewriter({ services: { providers } })).toBeUndefined();
  const host = nativeRewriter({ services: { providers }, textAssistant: { open: show as never } })!;
  await expect(host.rewrite('old')).rejects.toThrow();
  expect(await host.available()).toBe(true);
  expect(providers).toHaveBeenCalledWith('fp.ai.text-generation', 1);
  const answer = host.rewrite('old');
  // Within the click of the member.
  expect(show).toHaveBeenCalledWith('org.example.ai', { text: 'old', use: 'replace' });
  expect(await answer).toBe('new');
  show.mockResolvedValue(null);
  expect(await host.rewrite('old')).toBeNull();
  show.mockResolvedValue({ text: 5 });
  await expect(host.rewrite('old')).rejects.toThrow(TypeError);
  providers.mockResolvedValue([]);
  expect(await host.available()).toBe(false);
});
