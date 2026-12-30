import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AllSelection, TextSelection } from 'prosemirror-state';
import { EditorController } from '../../src/engine/editor';
import { reviewTransaction } from '../../src/engine/review';
import { schema } from '../../src/model/schema';
import { doc, p, posOf } from './helpers';

let editor: EditorController, mount: HTMLElement, mode: 'editing' | 'suggesting';

beforeEach(() => {
  vi.stubGlobal('ClipboardEvent', class extends Event { clipboardData = null; });
  Object.assign(Range.prototype, { getClientRects: () => [new DOMRect()], getBoundingClientRect: () => new DOMRect() });
  document.body.append(mount = document.createElement('div'));
  mode = 'editing';
  editor = new EditorController(mount, { doc: doc(p('before after')), reviewTransaction: (state, tr) => reviewTransaction(state, tr, mode, 'me') });
  const { view, state } = editor;
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, posOf(state.doc, 'after'))));
});
afterEach(() => {
  editor.destroy();
  mount.remove();
  vi.unstubAllGlobals();
});

const lines = () => { const found: string[] = []; editor.state.doc.forEach(node => { found.push(node.textContent); }); return found; };

it.each([['\n'], ['\r\n'], ['\r']])('keeps the empty lines of pasted plain text (%j)', end => {
  editor.view.pasteText(['one', '', '', '  two\tthree', 'four '].join(end));
  expect(lines()).toEqual(['before one', '', '', '  two\tthree', 'four after']);
});

it('puts one line into the text, with the formatting at the cursor', () => {
  const { view, state } = editor;
  view.dispatch(state.tr.addMark(1, state.doc.content.size - 1, schema.marks.bold.create()));
  view.pasteText('one ');
  expect(lines()).toEqual(['before one after']);
  expect(editor.state.doc.firstChild!.childCount).toBe(1);
  expect(editor.state.doc.firstChild!.firstChild!.marks.map(mark => mark.type.name)).toEqual(['bold']);
});

it('gives the same paragraphs, list items and cells when its own plain text comes back', () => {
  const cell = (text: string) => schema.node('table_cell', null, [p(text)]);
  const list = schema.node('bullet_list', null, ['three', 'four'].map(text => schema.node('list_item', null, [p(text)])));
  editor.setDocument(doc(p('one'), p(''), p('two'), list, schema.node('table', null, [schema.node('table_row', null, [cell('five'), cell('six')])])));
  const { view, state } = editor;
  const { text } = view.serializeForClipboard(new AllSelection(state.doc).content());
  expect(text).toBe('one\n\ntwo\nthree\nfour\nfive\nsix');
  editor.setDocument(doc(p('')));
  view.pasteText(text);
  expect(lines()).toEqual(['one', '', 'two', 'three', 'four', 'five', 'six']);
});

it.each(['editing', 'suggesting'] as const)('puts one line into a suggested insertion (%s)', current => {
  const change = schema.marks.reviewChange.create({ id: 's0123456789abcdef', actor: 'me', time: 1, kind: 'insertion' });
  editor.setDocument(doc(p('text ', schema.text('new words', [change]))));
  const { view, state } = editor;
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, posOf(state.doc, 'words'))));
  mode = current;
  view.pasteText('and more ');
  expect(lines()).toEqual(['text new and more words']);
  const pasted = editor.state.doc.nodeAt(posOf(editor.state.doc, 'more'))!;
  expect(pasted.marks.map(mark => mark.attrs.kind)).toEqual(current === 'editing' ? [] : ['insertion']);
});
