import { type Node as PMNode, Slice } from 'prosemirror-model';
import { redo, undo } from 'prosemirror-history';
import { type EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { ReplaceStep, replaceStep, type Step, type StepMap } from 'prosemirror-transform';

/** What other members have written since the document was opened, as places in the document as it is now. */
interface Part { from: number; to: number }
const othersKey = new PluginKey<Part[]>('others');

/** Marks steps of a transaction, by their index, as the work of others. */
export const markOthers = (tr: Transaction, steps: number[]) => tr.setMeta(othersKey, new Set(steps));
/** Whether a transaction has put back what others have written. */
export const isPutBack = (tr: Transaction) => !!tr.getMeta(othersKey);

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
      const theirs = tr.getMeta(othersKey) as Set<number> | undefined;
      tr.steps.forEach((step, i) => {
        const map = step.getMap();
        parts = mapped(parts, map);
        if (!theirs?.has(i) || samePicture(step, tr.docs[i])) return;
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

/** Whether a part holds a suggestion that nobody has decided yet. */
function suggested(slice: Slice): boolean {
  let found = false;
  slice.content.descendants(({ marks, attrs }) => {
    found ||= !!(attrs.formatChange || attrs.breakChange || attrs.rowChange) || marks.some(mark => mark.type.name === 'reviewChange');
  });
  return found;
}

/**
 * Applies a transaction. Undo and Redo replace the whole place of the member's own change, with everything that others have
 * written there since. So their text is taken out before and put back afterwards, unknown to the history: when it is
 * part of what the history keeps, the next Undo or Redo would bring it a second time.
 *
 * Two limits: what the other member types before their editor has received the Undo can be lost with the place that is taken
 * out, and their own Undo no longer removes the text that was put back.
 */
export function applyKeepingOthers(state: EditorState, tr: Transaction): { state: EditorState; transactions: readonly Transaction[] } {
  const back = tr.getMeta('history$') as { redo: boolean } | undefined;
  const removed = !back ? [] : (othersKey.getState(state) ?? []).filter(part => {
    if (!amount(state.doc.type.create(null, state.doc.slice(part.from, part.to).content))) return false;
    const left = tr.mapping.maps.reduce(mapped, [part]);
    return left.reduce((size, { from, to }) => size + to - from, 0) < part.to - part.from;
  });
  if (!removed.length) return state.applyTransaction(tr);
  // Only its author may add a suggestion. The service would refuse to have it put back when that is sent in a later request
  // than its removal, or when it was decided meanwhile. Then nothing more of this member would be stored.
  if (removed.some(({ from, to }) => suggested(state.doc.slice(from, to)))) return { state, transactions: [] };

  const out = state.tr.setMeta('addToHistory', false);
  for (const { from, to } of [...removed].reverse()) out.delete(from, to);
  const first = state.applyTransaction(out);
  let own: Transaction | undefined;
  (back!.redo ? redo : undo)(first.state, next => { own = next; });
  // Better no Undo than one that loses what somebody else has written.
  if (!own) return { state, transactions: [] };
  const second = first.state.applyTransaction(own);

  const put = second.state.tr.setMeta('addToHistory', false);
  const between = [...first.transactions.slice(1), ...second.transactions];
  for (const { from, to } of removed) {
    const at = between.reduce((place, { mapping }) => mapping.map(place, -1), out.mapping.map(from, -1));
    if (!putBack(put, put.mapping.map(at, 1), state.doc.slice(from, to))) return { state, transactions: [] };
  }
  const third = second.state.applyTransaction(markOthers(put, put.steps.map((_step, i) => i)).scrollIntoView());
  return { state: third.state, transactions: [...first.transactions, ...second.transactions, ...third.transactions] };
}
