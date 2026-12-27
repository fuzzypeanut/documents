import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { docFromJSON, docToJSON } from '../../src/model/document';
import { schema } from '../../src/model/schema';
import { DEFAULT_PAGE } from '../../src/model/page';
import { decideChanges, pendingChanges, reviewTransaction } from '../../src/engine/review';
import { setAlign, setPageSetup, toggleList } from '../../src/engine/commands';
import { doc, p, posOf } from './helpers';

const stateOf = (node: PMNode) => EditorState.create({ doc: node });
const suggest = (state: EditorState, tr: Transaction, actor = 'me') => reviewTransaction(state, tr, 'suggesting', actor);
const edit = (state: EditorState, tr: Transaction, actor = 'me') => reviewTransaction(state, tr, 'editing', actor);
const select = (state: EditorState, from: number, to = from) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
function command(state: EditorState, run: (state: EditorState, dispatch: (tr: Transaction) => void) => boolean) {
  let tr: Transaction | undefined;
  run(state, value => { tr = value; });
  return tr!;
}
const item = (...content: PMNode[]) => schema.node('list_item', null, content);
const decision = (kind = 'formatting', actor = 'me', before: unknown = null) => ({ id: 's0123456789abcdef', actor, time: 1, kind, source: null, before });

describe('tracked structure in Suggesting mode', () => {
  it('proposes paragraph formatting over a selection as one reversible decision', () => {
    const state = select(stateOf(doc(p('one'), p('two'))), 1, 8);
    const pending = state.apply(suggest(state, command(state, setAlign('center')))!);
    const [entry, ...others] = pendingChanges(pending.doc);
    expect(others).toEqual([]);
    expect(entry.ranges.map(range => range.scope)).toEqual(['paragraph', 'paragraph']);
    expect(pending.apply(decideChanges(pending, false)!).doc.eq(state.doc)).toBe(true);
    expect(pending.apply(decideChanges(pending, true)!).doc.firstChild!.attrs).toMatchObject({ align: 'center', formatChange: null });
    // Going back to the original formatting withdraws the proposal, also when the service reordered its keys.
    const stored = docToJSON(pending.doc);
    const reordered = stateOf(docFromJSON(JSON.parse(JSON.stringify(stored, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value))));
    const again = select(reordered, 1, 8);
    expect(again.apply(suggest(again, command(again, setAlign('left')))!).doc.eq(state.doc)).toBe(true);
    expect(suggest(again, command(again, setAlign('right')), 'peer')).toBeNull();
  });

  it('proposes page setup and cell color, and declines list changes', () => {
    const cell = (background: string | null) => schema.node('table_cell', { background }, [p('Cell')]);
    const state = stateOf(doc(p('Text'), schema.node('table', null, [schema.node('table_row', null, [cell(null)])])));
    const pending = state.apply(suggest(state, command(state, setPageSetup({ ...DEFAULT_PAGE, size: 'a4' })))!);
    expect(pendingChanges(pending.doc)[0].ranges[0]).toMatchObject({ scope: 'page', at: -1 });
    expect(pending.apply(decideChanges(pending, false)!).doc.eq(state.doc)).toBe(true);
    const at = posOf(state.doc, 'Cell') - 2;
    const colored = state.apply(suggest(state, state.tr.setNodeMarkup(at, undefined, { ...state.doc.nodeAt(at)!.attrs, background: '#ffeeaa' }))!);
    expect(pendingChanges(colored.doc)[0].ranges[0].scope).toBe('cell');
    expect(colored.apply(decideChanges(colored, false)!).doc.eq(state.doc)).toBe(true);
    expect(suggest(state, command(state, toggleList('bullet')))).toBeNull();
  });
});

describe('editing around a pending structure', () => {
  const before = { ...Object.fromEntries(Object.entries(p('x').attrs).filter(([key]) => !key.endsWith('Change'))), align: 'right' };
  it('keeps the decision intact and declines edits that would drop or extend it', () => {
    const pending = (actor: string) => stateOf(doc(schema.node('paragraph', { align: 'center', formatChange: decision('formatting', actor, before) }, [schema.text('abcd')]), p('end')));
    const own = pending('me'), peer = pending('peer');
    expect(edit(own, own.tr.insertText('x', 2))).not.toBeNull();
    expect(edit(own, own.tr.split(3))).not.toBeNull();
    expect(edit(peer, peer.tr.split(3))).toBeNull();
    expect(edit(own, command(own, setAlign('right')))).toBeNull();
    expect(edit(own, own.tr.delete(0, 6))).toBeNull();
  });

  it('leaves a pending break with the text that ends at it', () => {
    const state = stateOf(doc(schema.node('paragraph', { breakChange: decision('insertion') }, [schema.text('abcd')]), p('next')));
    const next = state.apply(edit(state, state.tr.split(3))!);
    expect([0, 1, 2].map(index => !!next.doc.child(index).attrs.breakChange)).toEqual([false, true, false]);
    expect(edit(state, state.tr.insert(6, schema.node('horizontal_rule')))).toBeNull();
  });

  it('decides an overlapping row and its text without touching other content', () => {
    const mark = schema.marks.reviewChange.create({ ...decision('deletion', 'peer'), id: 's1111111111111111' });
    const row = schema.node('table_row', { rowChange: decision('insertion') }, [schema.node('table_cell', null, [schema.node('paragraph', null, [schema.text('gone', [mark]), schema.text(' kept')])])]);
    const state = stateOf(doc(schema.node('table', null, [row]), p('After the table')));
    expect(state.apply(decideChanges(state, true)!).doc.textContent).toBe(' keptAfter the table');
    const rejected = state.apply(decideChanges(state, false)!);
    expect(rejected.doc.childCount).toBe(1);
    expect(rejected.doc.textContent).toBe('After the table');
    const alone = stateOf(doc(schema.node('table', null, [row])));
    expect(alone.apply(decideChanges(alone, false)!).doc.firstChild!.type.name).toBe('paragraph');
  });

  it('returns a rejected list item to the paragraph or list it came from', () => {
    const plain = { ...before, align: null };
    const list = schema.node('ordered_list', { order: 5 }, [item(p('five')), item(schema.node('paragraph', { formatChange: decision('formatting', 'me', { ...plain, list: null }) }, [schema.text('six')])), item(p('seven'))]);
    const state = stateOf(doc(list));
    const rejected = state.apply(decideChanges(state, false)!).doc;
    expect(rejected.content.content.map(node => [node.type.name, node.attrs.order])).toEqual([['ordered_list', 5], ['paragraph', undefined], ['ordered_list', 6]]);
    const bullets = schema.node('bullet_list', null, [item(p('one'))]);
    const lifted = schema.node('paragraph', { formatChange: decision('formatting', 'me', { ...plain, list: { type: 'bullet_list', listStyle: 'disc', order: 1 } }) }, [schema.text('two')]);
    const joined = stateOf(doc(bullets, lifted, bullets));
    const restored = joined.apply(decideChanges(joined, false)!).doc;
    expect(restored.childCount).toBe(1);
    expect(restored.firstChild!.childCount).toBe(3);
  });
});

describe('stored structural decisions', () => {
  const content = (attrs: unknown, node = 'paragraph') => ({ type: 'doc', content: [{ type: node, attrs }, { type: 'paragraph' }] });
  const before = { style: 'normal', align: null, indent: 0, firstIndent: 0, rightIndent: 0, lineHeight: null, spaceBefore: null, spaceAfter: null };
  it('accepts complete previous properties only', () => {
    const valid = decision('formatting', 'me', before);
    expect(docFromJSON(content({ formatChange: valid })).firstChild!.attrs.formatChange.before.style).toBe('normal');
    for (const invalid of [{ ...valid, kind: 'insertion' }, { ...valid, before: {} }, { ...valid, before: { ...before, style: 'x' } }, { ...valid, before: { ...before, extra: 1 } },
      { ...valid, before: { ...before, indent: 1e9 } }, { ...valid, before: { ...before, list: { type: 'table', listStyle: 'disc', order: 1 } } }, { ...valid, before: { page: DEFAULT_PAGE } }])
      expect(() => docFromJSON(content({ formatChange: invalid })), JSON.stringify(invalid)).toThrow();
    expect(() => docFromJSON(content({ section: null, formatChange: decision('formatting', 'me', { page: DEFAULT_PAGE }) }, 'page_break'))).toThrow();
    expect(() => docFromJSON({ type: 'doc', content: [{ type: 'bullet_list', content: [{ type: 'list_item', content: [{ type: 'paragraph', attrs: { breakChange: decision('insertion') } }] }] }, { type: 'paragraph' }] })).toThrow('following paragraph');
  });
});
