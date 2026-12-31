import { describe, expect, it } from 'vitest';
import { deleteSelection, splitBlock } from 'prosemirror-commands';
import { collab, getVersion, sendableSteps } from 'prosemirror-collab';
import { history, redo, redoDepth, undo, undoDepth } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import type { Step } from 'prosemirror-transform';
import { received } from '../../src/engine/collab';
import { applyKeepingOthers, othersPlugin } from '../../src/engine/others';
import { schema } from '../../src/model/schema';

const paragraph = (text = '') => schema.node('paragraph', null, text ? [schema.text(text)] : []);
const list = (text: string) => schema.node('bullet_list', null, [schema.node('list_item', null, [paragraph(text)])]);
const table = (...texts: string[]) => schema.node('table', null, [schema.node('table_row', null, texts.map(text => schema.node('table_cell', null, [paragraph(text)])))]);
const picture = (width: number) => schema.node('image', { src: 'data:image/png;base64,A', width });

function members(...blocks: PMNode[]) {
  const doc = schema.node('doc', null, blocks), stored = { steps: [] as Step[], ids: [] as string[] };
  const member = (id: string) => {
    let state = EditorState.create({ doc, plugins: [collab({ clientID: id }), history({ newGroupDelay: 0 }), othersPlugin()] });
    const dispatch = (tr: Transaction) => { state = applyKeepingOthers(state, tr).state; };
    const receive = () => {
      const from = getVersion(state);
      if (from < stored.steps.length) dispatch(received(state, stored.steps.slice(from), stored.ids.slice(from), id));
    };
    return {
      get state() { return state; },
      get text() { return state.doc.textBetween(0, state.doc.content.size, '|', node => node.type.name === 'image' ? '#' + node.attrs.width : ''); },
      dispatch, receive,
      undo: () => undo(state, dispatch),
      redo: () => redo(state, dispatch),
      /** What the editor knows as written by others. */
      get theirs() {
        const [, parts] = Object.entries(state).find(([name]) => name.startsWith('others$'))! as [string, { from: number; to: number }[]];
        return parts.map(({ from, to }) => state.doc.textBetween(from, to));
      },
      sync() {
        receive();
        for (const step of sendableSteps(state)?.steps ?? []) { stored.steps.push(step); stored.ids.push(id); }
        receive();
      },
      /** As the connector sends, 32 steps in a request, with the rule of the service: only its author may add a suggestion. */
      send() {
        const suggestions = (of: PMNode) => {
          const found = new Map<string, string>();
          of.descendants(node => {
            const change = node.marks.find(mark => mark.type.name === 'reviewChange')?.attrs;
            if (change && change.actor !== id) found.set(change.id, (found.get(change.id) ?? '') + node.text);
          });
          return found;
        };
        receive();
        for (let sendable; (sendable = sendableSteps(state)); receive()) {
          const before = stored.steps.reduce((now, step) => step.apply(now).doc!, doc), steps = sendable.steps.slice(0, 32);
          const old = suggestions(before);
          for (const [change, text] of suggestions(steps.reduce((now, step) => step.apply(now).doc!, before))) {
            if (old.get(change) !== text) throw new Error('The service refuses this edit.');
          }
          for (const step of steps) { stored.steps.push(step); stored.ids.push(id); }
        }
      },
    };
  };
  return [member('one'), member('two')];
}
type Member = ReturnType<typeof members>[number];
const deleteAll = (one: Member) => { one.dispatch(one.state.tr.setSelection(new AllSelection(one.state.doc))); deleteSelection(one.state, one.dispatch); };
const write = (text: string, at: number) => (member: Member) => member.dispatch(member.state.tr.insertText(text, at));

describe('Undo and Redo keep what another member has written meanwhile', () => {
  it.each<[string, PMNode[], (one: Member) => void, (two: Member) => void, string, string]>([
    ['after everything was deleted', [paragraph('one'), paragraph('two')], deleteAll, write('OTHER', 1), 'OTHER|one|two', 'OTHER|'],
    ['after a list and a table were deleted', [list('one'), table('two', 'three')], deleteAll, write('OTHER', 1), 'OTHER|one|two|three', 'OTHER|'],
    ['in several paragraphs', [paragraph('one'), paragraph('two')], deleteAll, two => {
      write('OTHER', 1)(two);
      two.dispatch(two.state.tr.setSelection(TextSelection.create(two.state.doc, 6)));
      splitBlock(two.state, two.dispatch);
      write('MORE', 8)(two);
    }, 'OTHER|MORE|one|two', 'OTHER|MORE|'],
    ['as a table', [paragraph('one')], deleteAll, two => two.dispatch(two.state.tr.insert(0, table('A', 'B')).insert(0, paragraph('C'))), 'C|A|B|one', 'C|A|B|'],
    ['in typed text', [paragraph('one'), paragraph('two')], write(' typed text', 4), write('OTHER', 8), 'oneOTHER|two', 'oneOTHER typed text|two'],
    ['at two places in typed text', [paragraph('one')], write(' typed text', 4), two => { write('A', 6)(two); write('B', 10)(two); }, 'oneAB', 'oneAB typed text'],
    ['in a new paragraph', [paragraph('one'), paragraph('two')], one => one.dispatch(one.state.tr.insert(5, paragraph('mine'))), write('OTHER', 8), 'one|OTHER|two', 'one|OTHER|mine|two'],
    ['next to typed text', [paragraph('one')], write(' typed', 4), write('OTHER', 10), 'oneOTHER', 'one typedOTHER'],
    ['but not the new size of a picture', [paragraph('one')], one => one.dispatch(one.state.tr.insert(4, picture(10))),
      two => two.dispatch(two.state.tr.setNodeMarkup(4, null, { ...two.state.doc.nodeAt(4)!.attrs, width: 20 })), 'one', 'one#20'],
  ])('%s', (_name, blocks, act, answer, undone, redone) => {
    const [one, two] = members(...blocks);
    act(one);
    one.sync();
    two.receive();
    answer(two);
    two.sync();
    one.receive();
    for (let round = 0; round < 3; round++) {
      one.undo();
      expect(one.text).toBe(undone);
      one.redo();
      expect(one.text).toBe(redone);
    }
    one.undo();
    one.sync();
    two.receive();
    expect(two.text).toBe(undone);
    expect(() => two.state.doc.check()).not.toThrow();
  });

  it('also when they go on before the Undo was sent', () => {
    const [one, two] = members(paragraph('one'), paragraph('two'));
    write(' typed text', 4)(one);
    one.sync();
    two.receive();
    write('OTHER', 8)(two);
    two.sync();
    one.receive();
    one.undo();
    write('Z', two.state.doc.content.size - 1)(two);
    two.sync();
    one.receive();
    expect(one.theirs).toEqual(['OTHER', 'Z']);
    one.redo();
    one.undo();
    one.sync();
    two.receive();
    expect(two.text).toBe('oneOTHER|twoZ');
  });

  it('but not while it is a suggestion that nobody has decided', () => {
    const [one, two] = members(paragraph('one'));
    write(' typed text', 4)(one);
    one.sync();
    two.receive();
    const mark = schema.marks.reviewChange.create({ id: 's-1', actor: 'two', kind: 'insertion', time: 1 });
    two.dispatch(two.state.tr.insert(8, schema.text('OTHER', [mark])));
    two.sync();
    one.receive();
    one.undo();
    expect(one.text).toBe('one typOTHERed text');
    expect(sendableSteps(one.state)).toBeNull();
    two.dispatch(two.state.tr.removeMark(8, 13, mark));
    two.sync();
    one.receive();
    one.undo();
    expect(one.text).toBe('oneOTHER');
  });

  // Both would be refused by the service, and then nothing of this member is stored any more.
  it.each([['many suggestions, which need several requests', 40, false], ['a suggestion that is withdrawn before the Undo was sent', 1, true]])('with %s', (_name, count, withdrawn) => {
    const [one, two] = members(paragraph('one'));
    write(' typed'.repeat(count), 4)(one);
    one.send();
    two.receive();
    const tr = two.state.tr;
    for (let i = count; i--;) tr.insert(6 + i * 6, schema.text('X', [schema.marks.reviewChange.create({ id: 's-' + i, actor: 'two', kind: 'insertion', time: 1 })]));
    two.dispatch(tr);
    two.send();
    one.receive();
    const before = one.text;
    one.undo();
    if (withdrawn) {
      two.dispatch(two.state.tr.delete(6, 7));
      two.send();
    }
    expect(() => one.send()).not.toThrow();
    two.receive();
    expect(one.state.doc.eq(two.state.doc)).toBe(true);
    expect(one.text).toBe(withdrawn ? before.replace('X', '') : before);
    write('Z', 1)(one);
    expect(() => one.send()).not.toThrow();
  });

  it('and are the same as without it for a member alone', () => {
    let seed = 11;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let run = 0; run < 100; run++) {
      const [one] = members(paragraph('start'), list('item'), table('cell', 'next'), paragraph('end'));
      let plain = EditorState.create({ doc: one.state.doc, plugins: [history({ newGroupDelay: 0 })] });
      const dispatch = (tr: Transaction) => { plain = plain.apply(tr); };
      for (let turn = 0; turn < 40; turn++) {
        const at = random(one.state.doc.content.size), end = random(one.state.doc.content.size), action = random(7);
        if (action === 0) { one.undo(); undo(plain, dispatch); }
        else if (action === 1) { one.redo(); redo(plain, dispatch); }
        else for (const [state, change] of [[one.state, one.dispatch], [plain, dispatch]] as const) {
          const chosen = state.tr.setSelection(TextSelection.between(state.doc.resolve(Math.min(at, end)), state.doc.resolve(Math.max(at, end))));
          if (action === 2) splitBlock(state.apply(chosen), change);
          else change(action === 3 ? chosen.deleteSelection() : action === 4 ? chosen.replaceSelectionWith(paragraph('own')) : chosen.insertText('own'));
        }
        if (random(2)) one.sync();
        expect(one.state.doc.eq(plain.doc)).toBe(true);
        expect([undoDepth(one.state), redoDepth(one.state)]).toEqual([undoDepth(plain), redoDepth(plain)]);
        expect(one.theirs).toEqual([]);
      }
    }
  });

  // With unsent edits the service orders them, and an edit can remove what was written in its place at the same time.
  it.each([['sent at once', true], ['sent later', false]])('through many edits of two members, %s', (_name, atOnce) => {
    let seed = 7, checked = 0;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let run = 0; run < 150; run++) {
      const [one, two] = members(paragraph('start'), list('item'), table('cell', 'next'), paragraph('end'));
      let written = 0, removed = false;
      for (let turn = 0; turn < 25; turn++) {
        const places: number[] = [];
        one.state.doc.descendants((node, pos) => { if (node.isTextblock) for (let at = 0; at <= node.content.size; at++) places.push(pos + 1 + at); });
        const at = places[random(places.length)], other = places[random(places.length)];
        const action = random(6);
        if (action === 0) one.dispatch(one.state.tr.insertText('mine', at));
        else if (action === 1) one.dispatch(one.state.tr.insert(one.state.doc.resolve(at).before(1), [list('own'), paragraph('own')][random(2)]));
        else if (action === 2) { one.dispatch(one.state.tr.setSelection(TextSelection.create(one.state.doc, at))); splitBlock(one.state, one.dispatch); }
        else if (action === 3 && !written) deleteAll(one);
        else if (action < 5) one.undo();
        else one.redo();
        if (atOnce || random(2)) one.sync();
        two.receive();
        // Only additions, so nothing of these may ever be missing or come twice.
        const count = (member: Member) => member.text.split('X').length - 1;
        if (atOnce) expect(count(one)).toBe(written);
        if (random(2)) {
          two.dispatch(two.state.tr.insertText('X', Math.min(other, two.state.doc.content.size) && TextSelection.near(two.state.doc.resolve(Math.min(other, two.state.doc.content.size))).from));
          written++;
          two.sync();
          one.receive();
        }
        if (atOnce) expect(count(one)).toBe(written);
        if (atOnce) expect(two.state.doc.eq(one.state.doc)).toBe(true);
        // Text that an own deletion at the same moment has removed comes back as part of the own Undo.
        removed ||= count(one) !== written;
        if (!removed) { expect(one.theirs.join('').split('X').length - 1).toBe(written); checked++; }
        one.state.doc.check();
      }
      one.sync();
      two.receive();
      expect(two.state.doc.eq(one.state.doc)).toBe(true);
    }
    expect(checked).toBeGreaterThan(1000);
  });
});
