import { type Node as PMNode, Slice } from 'prosemirror-model';
import { redo, undo } from 'prosemirror-history';
import { type EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { ReplaceStep, replaceStep, type Step, type StepMap } from 'prosemirror-transform';

/** What other members have written since the document was opened, as places in the document as it is now. */
interface Part { from: number; to: number }
const othersKey = new PluginKey<Part[]>('others');

/** Marks the steps from `first` up to `end` of a transaction as the work of others. */
export const markOthers = (tr: Transaction, first: number, end: number) => tr.setMeta(othersKey, { first, end });

/** What is left of the parts after a change. */
function mapped(parts: Part[], map: StepMap): Part[] {
  const changes: [number, number][] = [];
  map.forEach((from, to) => { changes.push([from, to]); });
  if (!changes.length) return parts;
  return parts.flatMap(({ from, to }) => {
    const left: Part[] = [];
    for (const [start, end] of changes) {
      if (end <= from || start >= to) continue;
      if (start > from) left.push({ from, to: start });
      from = end;
    }
    if (from < to) left.push({ from, to });
    return left.map(part => ({ from: map.map(part.from, 1), to: map.map(part.to, -1) }));
  });
}

/** Somebody who only resizes a picture has not written it. */
const samePicture = (step: Step, doc: PMNode) => step instanceof ReplaceStep && step.to - step.from === 1 && step.slice.size === 1 &&
  !!step.slice.content.firstChild!.attrs.src && step.slice.content.firstChild!.attrs.src === doc.nodeAt(step.from)?.attrs.src;

export const othersPlugin = () => new Plugin<Part[]>({
  key: othersKey,
  state: {
    init: () => [],
    apply(tr, parts) {
      const theirs = tr.getMeta(othersKey) as { first: number; end: number } | undefined;
      tr.steps.forEach((step, i) => {
        const map = step.getMap();
        parts = mapped(parts, map);
        if (!theirs || i < theirs.first || i >= theirs.end || samePicture(step, tr.docs[i])) return;
        const all = [...parts];
        map.forEach((_from, _to, from, to) => { if (from < to) all.push({ from, to }); });
        parts = [];
        for (const part of all.sort((a, b) => a.from - b.from)) {
          const last = parts.at(-1);
          if (last && last.to >= part.from) last.to = Math.max(last.to, part.to);
          else parts.push({ ...part });
        }
      });
      return parts;
    },
  },
});

/** The characters, pictures and lines of a document. */
function amount(doc: PMNode): number {
  let count = 0;
  doc.descendants(node => { if (node.isLeaf) count += node.nodeSize; });
  return count;
}

/** At the place itself, or else as blocks of their own behind it. */
function putBack(tr: Transaction, at: number, slice: Slice): boolean {
  const $at = tr.doc.resolve(at), wanted = amount(tr.doc) + amount(tr.doc.type.create(null, slice.content));
  for (const [place, content] of [[at, slice], [$at.depth ? $at.after(1) : at, new Slice(slice.content, 0, 0)]] as const) {
    const step = replaceStep(tr.doc, place, place, content);
    const { doc } = step?.apply(tr.doc) ?? {};
    if (!doc || amount(doc) !== wanted) continue;
    tr.step(step!);
    return true;
  }
  return false;
}

/**
 * Applies a transaction. Undo and Redo replace the whole place of the member's own change, with everything that others have
 * written there since. So their text is taken out before and put back afterwards, unknown to the history: when it is
 * part of what the history keeps, the next Undo or Redo would bring it a second time.
 */
export function applyKeepingOthers(state: EditorState, tr: Transaction): { state: EditorState; transactions: readonly Transaction[] } {
  const back = tr.getMeta('history$') as { redo: boolean } | undefined;
  const removed = !back ? [] : (othersKey.getState(state) ?? []).filter(part => {
    if (!amount(state.doc.type.create(null, state.doc.slice(part.from, part.to).content))) return false;
    const left = tr.mapping.maps.reduce(mapped, [part]);
    return left.reduce((size, { from, to }) => size + to - from, 0) < part.to - part.from;
  });
  if (!removed.length) return state.applyTransaction(tr);

  const out = state.tr.setMeta('addToHistory', false);
  for (const { from, to } of [...removed].reverse()) out.delete(from, to);
  const first = state.applyTransaction(out);
  let own: Transaction | undefined;
  (back!.redo ? redo : undo)(first.state, next => { own = next; });
  if (!own) return state.applyTransaction(tr);
  const second = first.state.applyTransaction(own);

  const put = second.state.tr.setMeta('addToHistory', false);
  const between = [...first.transactions.slice(1), ...second.transactions];
  for (const { from, to } of removed) {
    const at = between.reduce((place, { mapping }) => mapping.map(place, -1), out.mapping.map(from, -1));
    // Better no Undo than one that loses what somebody else has written.
    if (!putBack(put, put.mapping.map(at, 1), state.doc.slice(from, to))) return { state, transactions: [] };
  }
  const third = second.state.applyTransaction(markOthers(put, 0, put.steps.length).scrollIntoView());
  return { state: third.state, transactions: [...first.transactions, ...second.transactions, ...third.transactions] };
}
