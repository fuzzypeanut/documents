import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import { EditorController } from '../../src/engine/editor';
import { schema } from '../../src/model/schema';
import { doc, p, posOf } from './helpers';

let editor: EditorController, mount: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('ClipboardEvent', class extends Event { clipboardData = null; });
  Object.assign(Range.prototype, { getClientRects: () => [new DOMRect()], getBoundingClientRect: () => new DOMRect() });
  document.body.append(mount = document.createElement('div'));
  editor = new EditorController(mount, { doc: doc(p('before after')) });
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
