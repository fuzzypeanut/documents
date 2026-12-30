import { expect, it, vi } from 'vitest';
import { EditorState, type Transaction } from 'prosemirror-state';
import { collab, getVersion, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { history, redo, undo } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import type { Step } from 'prosemirror-transform';
import type { EditorView } from 'prosemirror-view';
import { createCollabConnector } from '../../src/engine/collab';
import { CONTENT_NODE } from '../../src/model/content';
import { schema } from '../../src/model/schema';
import { inSmallSteps } from '../../src/model/stored';

it('ends a run after 16 rounds, keeps the edits pending and goes on at the next tick', async () => {
  let accept = false;
  let tick = () => {};
  // Another member always saves first, so the service refuses the edit and the next answer brings one more character.
  const other = { stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'x' }] } };
  const authority = {
    stepsSince: vi.fn(async (_id: string, version: number) => version < others ? { steps: [other], clientIDs: ['b'], version: version + 1 }
      : pushed ? { steps: pushed.steps, clientIDs: pushed.steps.map(() => 'a'), version: version + pushed.steps.length }
        : { steps: [], clientIDs: [], version }),
    push: vi.fn(async (_id: string, _version: number, steps: unknown[]) => { if (accept) pushed = { steps }; else others++; return accept; }),
    subscribe: (_id: string, onSteps: () => void) => { tick = onSteps; return () => {}; },
  };
  let others = 1;
  let pushed: { steps: unknown[] } | undefined;
  const updated = vi.fn();
  const failed = vi.fn();
  const connector = createCollabConnector(authority as never, 'file', 0, 'a', { updated, failed });
  const view = {
    state: EditorState.create({ schema, plugins: [connector.plugin, connector.presencePlugin] }),
    dispatch(tr: any) { view.state = view.state.apply(tr); },
  };
  view.dispatch(view.state.tr.insertText('Edit', 1));
  connector.start(view as unknown as EditorView);
  await expect(connector.sync()).resolves.toBe(false);
  expect(authority.stepsSince).toHaveBeenCalledTimes(16);
  expect(authority.push).toHaveBeenCalledTimes(16);
  expect(connector.pending()).toBe(true);
  expect(failed).not.toHaveBeenCalled();
  // Every update reports pending edits, so the editor never shows them as saved.
  expect(updated.mock.calls.map(([, pending]) => pending)).toEqual(Array(16).fill(true));
  accept = true;
  tick();
  await vi.waitFor(() => expect(connector.pending()).toBe(false));
  expect(authority.push).toHaveBeenCalledTimes(17);
  expect(updated.mock.lastCall![1]).toBe(false);
  expect(failed).not.toHaveBeenCalled();
  connector.stop();
});

it.each([['small pictures', 10, false], ['large pictures', 2_500_000, false], ['small inserted pictures', 10, true], ['large inserted pictures', 2_500_000, true]])('keeps the text of another member and the order of Undo and Redo around a deletion of %s', (_name, length, inserted) => {
  const picture = (id: string) => schema.node('image', { src: 'data:image/png;base64,' + id.repeat(length) });
  const paragraph = (text: string) => schema.node('paragraph', null, [schema.text(text)]);
  // From another application, each is a block.
  const content = (id: string) => schema.node(CONTENT_NODE, { provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', alt: 'Chart', name: 'Chart',
    takenAt: '2026-12-30T10:00:00.000Z', picture: { png: id.repeat(length), width: 1, height: 1, scale: 1 } });
  const start = schema.node('doc', null, inserted ? [paragraph('start '), content('A'), content('C'), paragraph(' mid '), content('B'), paragraph(' end')]
    : [schema.node('paragraph', null, [schema.text('start '), picture('A'), picture('C'), schema.text(' mid '), picture('B'), schema.text(' end')])]);
  const stored = { steps: [] as Step[], ids: [] as string[], doc: start };
  const member = (id: string) => ({ id, state: EditorState.create({ doc: start, plugins: [collab({ clientID: id }), history({ newGroupDelay: 0 })] }) });
  const [one, two] = [member('one'), member('two')];
  const receive = (to: typeof one) => {
    const from = getVersion(to.state);
    if (from < stored.steps.length) to.state = to.state.apply(receiveTransaction(to.state, stored.steps.slice(from), stored.ids.slice(from), { mapSelectionBackward: true }));
  };
  const sync = (from: typeof one) => {
    receive(from);
    for (const step of sendableSteps(from.state)?.steps ?? []) {
      expect(JSON.stringify(step.toJSON()).length).toBeLessThan(3_900_000);
      stored.steps.push(step);
      stored.ids.push(from.id);
      stored.doc = step.apply(stored.doc).doc!;
    }
    receive(from);
    expect(from.state.doc.eq(stored.doc)).toBe(true);
  };
  const edit = (tr: Transaction) => { one.state = one.state.apply(inSmallSteps(one.state, tr)); };
  const types = (text: string, at: (doc: PMNode) => number) => {
    receive(two);
    two.state = two.state.apply(two.state.tr.insertText(text, at(two.state.doc)));
    sync(two);
  };
  const shown = (doc: PMNode) => doc.textBetween(0, doc.content.size, '', node => (node.attrs.src ?? node.attrs.picture?.png)?.at(-1) ?? '');
  const before = () => 1, after = (doc: PMNode) => doc.content.size - 1, inside = (doc: PMNode) => { let at = 0; doc.descendants((node, pos) => { if (node.type.name === 'image') at = pos; else if (node.type.name === CONTENT_NODE) at = pos - 1; }); return at; };

  edit(one.state.tr.insertText('typed ', 1));
  sync(one);
  edit(one.state.tr.delete(13, after(one.state.doc) - 3));
  sync(one);
  expect(shown(stored.doc)).toBe('typed start end');
  // Each time the other member was faster, so the steps of Undo and Redo move over that text before they are stored.
  types('<', before);
  undo(one.state, edit);
  sync(one);
  expect(shown(stored.doc)).toBe('<typed start AC mid B end');
  types('=', inside);
  types('>', after);
  redo(one.state, edit);
  sync(one);
  types('[', before);
  undo(one.state, edit);
  sync(one);
  expect(shown(stored.doc)).toBe('[<typed start AC mid =B end>');
  types('*', inside);
  undo(one.state, edit);
  types(']', after);
  sync(one);
  expect(shown(stored.doc)).toBe('[<start AC mid =*B end>]');
  expect(undo(one.state)).toBe(false);
  for (let round = 0; round < 3; round++) {
    redo(one.state, edit);
    types('.', after);
    redo(one.state, edit);
    types(':', before);
    sync(one);
    undo(one.state, edit);
    types('-', inside);
    undo(one.state, edit);
    types('+', before);
    sync(one);
  }
  sync(two);
  expect(two.state.doc.eq(one.state.doc)).toBe(true);
  const last = shown(stored.doc);
  expect(last.replace(/[^a-zABC ]/g, '')).toBe('start AC mid B end');
  for (const [text, count] of [['.', 3], [':', 3], ['+', 3], ['[', 1], ['<', 1], ['>', 1], [']', 1]] as const) expect(last.split(text)).toHaveLength(count + 1);
});

it('takes back the deletion of large pictures next to each other in steps that fit in a request', () => {
  const picture = schema.node('image', { src: 'data:image/png;base64,' + 'A'.repeat(2_500_000) });
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [picture, picture, picture])]);
  let state = EditorState.create({ doc, plugins: [collab({ clientID: 'one' }), history()] });
  const dispatch = (tr: Transaction) => {
    const fitted = inSmallSteps(state, tr);
    expect(Math.max(...fitted.steps.map(step => JSON.stringify(step.toJSON()).length))).toBeLessThan(3_900_000);
    state = state.apply(fitted);
  };
  dispatch(state.tr.delete(1, 4));
  for (let round = 0; round < 2; round++) {
    undo(state, dispatch);
    expect(state.doc.eq(doc)).toBe(true);
    redo(state, dispatch);
    expect(state.doc.childCount + state.doc.firstChild!.childCount).toBe(1);
  }
});

it('keeps what another member writes while large content that is alone in its place comes back in several requests', () => {
  const content = (id: string) => schema.node(CONTENT_NODE, { provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', alt: 'Chart', name: 'Chart',
    takenAt: '2026-12-30T10:00:00.000Z', picture: { png: id.repeat(2_500_000), width: 1, height: 1, scale: 1 } });
  const row = schema.node('table_row', null, ['A', 'B'].map(id => schema.node('table_cell', null, [content(id)])));
  const start = schema.node('doc', null, [schema.node('table', null, [row])]);
  let one = EditorState.create({ doc: start, plugins: [collab({ clientID: 'one' }), history()] });
  let two = EditorState.create({ doc: start, plugins: [collab({ clientID: 'two' })] });
  const edit = (tr: Transaction) => { one = one.apply(inSmallSteps(one, tr)); };
  const text = (doc: PMNode) => { let all = ''; doc.descendants(node => { if (node.isText) all += node.text; }); return all; };
  let written = '', requests = 0;
  const store = () => {
    for (; sendableSteps(one); requests++) {
      const step = sendableSteps(one)!.steps[0];
      [one, two] = [one, two].map(state => state.apply(receiveTransaction(state, [step], ['one']))) as [EditorState, EditorState];
      // The other member writes in every paragraph and above every line that there is between two requests.
      const places: [number, string][] = [];
      two.doc.descendants((node, pos) => { if (node.isTextblock) places.push([pos + 1, 'text']); else if (node.type.name === 'horizontal_rule') places.push([pos, 'line']); });
      for (const [at, place] of places.reverse()) {
        two = two.apply(place === 'text' ? two.tr.insertText('x', at) : two.tr.insert(at, schema.node('paragraph', null, [schema.text('x')])));
        written += 'x';
      }
      const steps = sendableSteps(two)?.steps ?? [];
      if (steps.length) [one, two] = [one, two].map(state => state.apply(receiveTransaction(state, steps, steps.map(() => 'two')))) as [EditorState, EditorState];
      expect(text(two.doc)).toBe(written);
    }
  };
  edit(one.tr.replaceWith(0, start.content.size, schema.node('paragraph')));
  while (sendableSteps(one)) {
    const steps = sendableSteps(one)!.steps;
    [one, two] = [one, two].map(state => state.apply(receiveTransaction(state, steps, steps.map(() => 'one')))) as [EditorState, EditorState];
  }
  undo(one, edit);
  store();
  expect(requests).toBeGreaterThan(2);
  expect(one.doc.eq(two.doc)).toBe(true);
  const found: string[] = [];
  one.doc.descendants(node => { if (node.type.name === CONTENT_NODE) found.push(node.attrs.picture.png.at(-1)); });
  expect(found).toEqual(['A', 'B']);
  expect(written.length).toBeGreaterThan(1);
  expect(text(one.doc)).toBe(written);
  one.doc.check();
});

it.each(['image', CONTENT_NODE])('asks for a copy before the first part of an edit that removes nodes of the type %s and needs several requests', async type => {
  const picture = schema.node('paragraph', null, [schema.node('image', { src: 'data:image/png;base64,' + 'A'.repeat(120_000) })]);
  const inserted = schema.node(CONTENT_NODE, { provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', alt: 'Chart', name: 'Chart',
    takenAt: '2026-12-30T10:00:00.000Z', picture: { png: 'A'.repeat(120_000), width: 1, height: 1, scale: 1 } });
  const doc = schema.node('doc', null, type === 'image' ? Array(40).fill(picture) : [schema.node('paragraph'), ...Array(40).fill(inserted)]);
  const stored: { steps: unknown[]; ids: string[] } = { steps: [], ids: [] };
  const sent: [number, boolean][] = [];
  const authority = {
    stepsSince: async (_id: string, version: number) => ({ steps: stored.steps.slice(version), clientIDs: stored.ids.slice(version), version: stored.steps.length }),
    push: async (_id: string, _version: number, steps: unknown[], _client: string, keep: boolean) => {
      sent.push([steps.length, keep]);
      stored.steps.push(...steps);
      stored.ids.push(...steps.map(() => 'one'));
      return true;
    },
    subscribe: () => () => {},
  };
  const connector = createCollabConnector(authority as never, 'file', 0, 'one', { updated() {}, failed() {} });
  const view = {
    state: EditorState.create({ doc, plugins: [connector.plugin, connector.presencePlugin, history()] }),
    dispatch(tr: Transaction) { view.state = view.state.apply(inSmallSteps(view.state, tr)); },
  };
  connector.start(view as unknown as EditorView);
  const sends = async (change: () => void) => {
    sent.length = 0;
    change();
    await vi.waitFor(async () => { await connector.sync(); expect(connector.pending()).toBe(false); });
    return [...sent];
  };
  expect(await sends(() => view.dispatch(view.state.tr.insertText('small', 1)))).toEqual([[1, false]]);
  expect(await sends(() => view.dispatch(view.state.tr.delete(0, view.state.doc.content.size)))).toEqual([[32, true], [9, false]]);
  expect(await sends(() => undo(view.state, view.dispatch))).toEqual([[32, false], [9, false]]);
  expect(await sends(() => redo(view.state, view.dispatch))).toEqual([[32, true], [9, false]]);
  // Many steps that remove no picture need no copy.
  undo(view.state, view.dispatch);
  await sends(() => {});
  const marks = view.state.tr;
  for (let at = 0; at < 40; at++) marks.insertText('x', 1);
  expect(await sends(() => view.dispatch(marks))).toEqual([[32, false], [8, false]]);
  connector.stop();
});