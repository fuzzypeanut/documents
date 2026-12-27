import { Fragment, Slice, type Mark, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { AddMarkStep, RemoveMarkStep, ReplaceStep, Transform, canJoin } from 'prosemirror-transform';
import { newId } from '../model/document';
import { breakHasTarget, restoredAttributes, restoredText, trackedProperties, type ListMembership, type StyleText } from '../model/formatting';
import { schema } from '../model/schema';

export type ChangeKind = 'insertion' | 'deletion' | 'formatting';
export type Change = { id: string; actor: string; time: number; kind: ChangeKind; source?: string | null; before?: unknown[] | Record<string, unknown> | null };
type Range = { from: number; to: number; mark?: Mark; /** Start of the structure, or -1 for the document. */ at: number; scope: Scope };
type Scope = 'text' | 'break' | 'row' | 'paragraph' | 'cell' | 'page';
const scopes: Record<string, Scope> = { paragraph: 'paragraph', table_cell: 'cell', table_header: 'cell', page_break: 'page', doc: 'page' };

export function pendingChanges(doc: PMNode) {
  const changes = new Map<string, { change: Change; ranges: Range[] }>();
  const add = (change: Change, range: Range) => {
    const entry = changes.get(change.id) ?? { change, ranges: [] };
    entry.ranges.push(range);
    changes.set(change.id, entry);
  };
  const structure = (change: Change, at: number, scope: Scope) => {
    const from = TextSelection.near(doc.resolve(Math.max(0, at + 1))).from;
    add(change, { from, to: from, at, scope });
  };
  if (doc.attrs.formatChange) structure(doc.attrs.formatChange, -1, 'page');
  doc.descendants((node, pos) => {
    if (node.attrs.rowChange) structure(node.attrs.rowChange, pos, 'row');
    if (node.attrs.formatChange) structure(node.attrs.formatChange, pos, scopes[node.type.name]);
    if (node.attrs.breakChange) {
      const end = pos + node.nodeSize - 1;
      add(node.attrs.breakChange, { from: end, to: end, at: end, scope: 'break' });
    }
    if (!node.isText) return;
    const mark = tracked(node);
    if (mark) add(mark.attrs as Change, { from: pos, to: pos + node.nodeSize, mark, at: pos, scope: 'text' });
  });
  return [...changes.values()];
}

const tracked = (node: PMNode) => node.marks.find(mark => mark.type === schema.marks.reviewChange);
const reviewMeta = 'documents-review';
export const allowReviewDecision = (tr: Transaction) => tr.setMeta(reviewMeta, true);
export const unsupportedSuggestion = 'Suggesting supports text, paragraph breaks, single unmerged table rows, page setup, cell color, and character and paragraph formatting. Resolve any overlapping suggestions before editing.';
const formatting = new Set(['bold','italic','underline','strike','fontFamily','fontSize','color','highlight','superscript','subscript']);

function suggestFormatting(state:EditorState, tr:Transaction, actor:string) {
  if (!tr.steps.every(step=>(step instanceof AddMarkStep || step instanceof RemoveMarkStep) && formatting.has(step.mark.type.name))) return null;
  const spans: {from:number;to:number;before:unknown[]}[]=[];
  let valid=true;
  state.doc.descendants((node,pos)=>{
    if (!node.isInline) return;
    const to=pos+node.nodeSize;
    const ranges=tr.steps.map(step=>step as AddMarkStep|RemoveMarkStep)
      .filter(step=>step.from<to && step.to>pos).sort((a,b)=>a.from-b.from);
    if (!ranges.length) return;
    if (!node.isText || tracked(node) || schema.marks.link.isInSet(node.marks)) {valid=false;return;}
    const before=node.marks.filter(mark=>formatting.has(mark.type.name)).map(mark=>mark.toJSON());
    for (const range of ranges) {
      const start=Math.max(pos,range.from), end=Math.min(to,range.to);
      const last=spans.at(-1);
      if (last && last.to>=start && last.before===before) last.to=Math.max(last.to,end);
      else spans.push({from:start,to:end,before});
    }
  });
  if (!valid || !spans.length) return null;
  for(const {from,to,before} of spans) tr.addMark(from,to,schema.marks.reviewChange.create({
    id:newId('s'),actor,time:Date.now(),kind:'formatting',before,
  }));
  return tr.setMeta(reviewMeta,true);
}

/** Compare plain values without regard to key order, which the service may change. */
const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** Record paragraph, cell and page property edits, which leave every position in place, as pending changes. */
function suggestProperties(state: EditorState, tr: Transaction, actor: string) {
  if (tr.doc.content.size !== state.doc.content.size) return null;
  const edits: { pos: number; old: PMNode; next: PMNode }[] = [];
  const compare = (old: PMNode, pos: number) => {
    const next = pos < 0 ? tr.doc : tr.doc.nodeAt(pos);
    const before = trackedProperties(old);
    if (before && next?.type === old.type && !same(before, trackedProperties(next))) edits.push({ pos, old, next });
  };
  compare(state.doc, -1);
  state.doc.descendants(compare);
  if (!edits.length) return null;
  const setAttributes = (target: Transform, pos: number, node: PMNode, attrs: PMNode['attrs']) => {
    if (pos >= 0) target.setNodeMarkup(pos, undefined, attrs, node.marks);
    else for (const [key, value] of Object.entries(attrs)) if (!same(value, target.doc.attrs[key])) target.setDocAttribute(key, value);
  };
  // Anything else in the transaction, such as a changed list, is not a property edit.
  const undone = new Transform(tr.doc);
  for (const { pos, old } of edits) setAttributes(undone, pos, old, old.attrs);
  if (!undone.doc.eq(state.doc)) return null;
  const ids = new Map<string, Change>();
  for (const { pos, old, next } of edits) {
    const pending = old.attrs.formatChange as Change | null;
    if (pending && (pending.actor !== actor || !pending.before)) return null;
    const before = trackedProperties(old)!;
    const key = old.type.name + JSON.stringify(before);
    const change = pending ?? ids.get(key) ?? { id: newId('s'), actor, time: Date.now(), kind: 'formatting', source: null, before };
    if (!pending) ids.set(key, change);
    const restored = pending && same(trackedProperties(next), pending.before);
    setAttributes(tr, pos, next, { ...next.attrs, formatChange: restored ? null : change });
  }
  return tr.setMeta(reviewMeta, true);
}

/** Pending structural decisions with the properties and list each one depends on. */
function structures(doc: PMNode) {
  const found = new Map<string, { actor: string; change: string; states: string[] }>();
  let valid = true;
  const visit = (node: PMNode, parent: PMNode | null, index: number, list: PMNode | null, itemIndex: number) => {
    for (const field of ['formatChange', 'breakChange', 'rowChange']) {
      const change = node.attrs[field] as Change | null | undefined;
      if (!change) continue;
      const entry = found.get(change.id) ?? { actor: change.actor, change: JSON.stringify(change), states: [] };
      entry.states.push(field === 'formatChange' ? JSON.stringify([trackedProperties(node), parent?.type.name === 'list_item' && index === 0 && list?.type.name]) : field);
      if (field === 'breakChange' && !breakHasTarget(parent!, index, list, itemIndex)) valid = false;
      if (field !== 'formatChange' && entry.states.length > 1) valid = false;
      found.set(change.id, entry);
    }
    if (!node.isTextblock) node.forEach((child, _, i) => visit(child, node, i, node.type.name === 'list_item' ? parent : null, index));
  };
  visit(doc, null, 0, null, 0);
  return { found, valid };
}

/** Editing around a pending structural decision must leave that decision intact. */
function keepsStructures(before: PMNode, after: PMNode, actor: string) {
  const old = structures(before).found;
  const next = structures(after);
  if (!next.valid) return false;
  for (const [id, { actor: owner, change, states }] of old) {
    const kept = next.found.get(id);
    if (!kept || kept.change !== change || kept.states.some(state => !states.includes(state)) ||
        kept.states.length < states.length || (owner !== actor && kept.states.length > states.length)) return false;
  }
  return true;
}

/** Splitting a paragraph repeats its attributes. The pending break stays with the text that ends at it. */
function keepLastBreak(tr: Transaction) {
  const last = new Map<string, number>();
  const extra: number[] = [];
  tr.doc.descendants((node, pos) => {
    const id = node.attrs.breakChange?.id;
    if (!id) return !node.isTextblock;
    if (last.has(id)) extra.push(last.get(id)!);
    last.set(id, pos);
    return false;
  });
  for (const pos of extra) tr.setNodeMarkup(pos, undefined, { ...tr.doc.nodeAt(pos)!.attrs, breakChange: null });
}

/** Text typed inside one paragraph cannot disturb a structural decision, so skip the document scan. */
const plainText = (state: EditorState, tr: Transaction) => tr.steps.length === 1 && tr.steps[0] instanceof ReplaceStep &&
  !tr.steps[0].slice.openStart && !tr.steps[0].slice.openEnd && state.doc.resolve(tr.steps[0].from).parent.isTextblock &&
  state.doc.resolve(tr.steps[0].from).sameParent(state.doc.resolve(tr.steps[0].to));

export function reviewTransaction(state: EditorState, transaction: Transaction, mode: 'editing' | 'viewing' | 'suggesting', actor: string) {
  if (!transaction.docChanged || transaction.getMeta(reviewMeta) || transaction.getMeta('collab$') ||
      transaction.getMeta('history$') || transaction.getMeta('rebased') !== undefined) return transaction;

  const step = transaction.steps[0];
  if (mode !== 'suggesting') {
    for (let index = 0; index < transaction.steps.length; index++) {
      const current = transaction.steps[index];
      let blocked = false;
      if (current instanceof ReplaceStep) current.slice.content.descendants(node => {
        if (tracked(node) || node.attrs.rowChange) blocked = true;
      });
      if(current instanceof AddMarkStep || current instanceof RemoveMarkStep) {
        transaction.docs[index].nodesBetween(current.from,current.to,node=>{
          if(tracked(node)?.attrs.kind==='formatting') blocked=true;
        });
      }
      current.getMap().forEach((from, to) => {
        if (from === to) return;
        transaction.docs[index].nodesBetween(from, to, node => {
          if (tracked(node) || node.attrs.rowChange) blocked = true;
        });
      });
      if (blocked) return null;
    }
    if (!plainText(state, transaction) && !(step instanceof AddMarkStep || step instanceof RemoveMarkStep)) {
      keepLastBreak(transaction);
      if (!keepsStructures(state.doc, transaction.doc, actor)) return null;
    }
    return transaction;
  }
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) return suggestFormatting(state,transaction,actor);
  const properties = suggestProperties(state, transaction, actor);
  if (properties) return properties;
  if (transaction.steps.length !== 1 || !(step instanceof ReplaceStep)) return null;
  const start=state.doc.resolve(step.from), end=state.doc.resolve(step.to);
  if (start.sameParent(end) && start.parent.type===schema.nodes.table && !step.slice.openStart && !step.slice.openEnd) {
    const table=start.parent;
    const insertion=step.from===step.to && step.slice.content.childCount===1;
    const row=insertion?step.slice.content.firstChild:start.nodeAfter;
    if (row?.type!==schema.nodes.table_row || row.attrs.rowChange ||
        (!insertion && (step.slice.size || step.to-step.from!==row.nodeSize))) return null;
    const unsupported=(candidate:PMNode)=>candidate.content.content.some(cell=>cell.attrs.rowspan!==1);
    if (unsupported(row)||table.content.content.some(unsupported)) return null;
    let nested=false;
    row.descendants(child=>{if (tracked(child)||child.attrs.breakChange||child.attrs.rowChange||child.attrs.formatChange) nested=true;});
    if (nested) return null;
    const tr=insertion?transaction:state.tr;
    const rowChange={id:newId('s'),actor,time:Date.now(),kind:insertion?'insertion':'deletion',source:null,before:null};
    tr.setNodeMarkup(step.from,undefined,{...row.attrs,rowChange});
    return tr.setMeta(reviewMeta,true);
  }
  // Text entered inside one's own proposed row belongs to that row decision.
  if (start.sameParent(end) && start.parent.type===schema.nodes.paragraph && start.depth>=3) {
    const change=start.node(start.depth-2).attrs.rowChange;
    if (change) {
      if (change.actor!==actor || change.kind!=='insertion' || step.slice.openStart || step.slice.openEnd ||
          step.slice.content.content.some(child=>!child.isText || tracked(child))) return null;
      return transaction.setMeta(reviewMeta,true);
    }
  }
  if (start.depth===1 && end.depth===1 && start.parent.type===schema.nodes.paragraph &&
      end.parent.type===schema.nodes.paragraph && !start.parent.attrs.breakChange) {
    const split=step.from===step.to && step.slice.openStart===1 && step.slice.openEnd===1 &&
      step.slice.content.childCount===2 && step.slice.size===2 &&
      [step.slice.content.firstChild,step.slice.content.lastChild].every(node=>node?.type===schema.nodes.paragraph);
    const join=!step.slice.size && start.end()===step.from && end.start()===step.to && step.to===step.from+2;
    const pending=start.parent.attrs.formatChange as Change | null;
    // Splitting would extend a colleague's formatting decision. Joining would drop the second paragraph's.
    if (split && pending && pending.actor!==actor) return null;
    if (split||join) {
      const tr=split?transaction:state.tr;
      const breakChange={id:newId('s'),actor,time:Date.now(),kind:split?'insertion':'deletion',source:null,before:null};
      tr.setNodeMarkup(start.before(),undefined,{...start.parent.attrs,breakChange});
      return tr.setMeta(reviewMeta,true);
    }
  }
  if (step.slice.openStart || step.slice.openEnd) return null;
  const from = state.doc.resolve(step.from);
  const to = state.doc.resolve(step.to);
  if (!from.sameParent(to) || from.parent.type !== schema.nodes.paragraph) return null;

  const removed = state.doc.slice(step.from, step.to).content;
  const inserted: PMNode[] = [];
  let supported = true;
  removed.forEach(node => {
    // A colleague's already-pending suggestion needs an explicit review decision.
    const mark = tracked(node);
    if (!node.isText || (mark && (mark.attrs.kind !== 'insertion' || mark.attrs.actor !== actor))) supported = false;
  });
  step.slice.content.forEach(node => {
    if (!node.isText || tracked(node)) supported = false;
    inserted.push(node);
  });
  if (!supported) return null;

  const tr = state.tr;
  const time = Date.now();
  // Use one identity for each contiguous operation. Existing proposed insertions
  // by the same actor can be shortened without proposing deletion of unaccepted text.
  const deletion = schema.marks.reviewChange.create({ id: newId('s'), actor, time, kind: 'deletion' });
  const retained: PMNode[] = [];
  removed.forEach(node => {
    if (!tracked(node)) retained.push(node.mark(deletion.addToSet(node.marks)));
  });
  const earlier = from.nodeBefore && tracked(from.nodeBefore);
  const insertion = step.from === step.to && earlier && earlier.attrs.kind === 'insertion' &&
    earlier.attrs.actor === actor && time - earlier.attrs.time < 2_000 ? earlier :
    schema.marks.reviewChange.create({ id: newId('s'), actor, time, kind: 'insertion' });
  const replacement = Fragment.fromArray([...retained, ...inserted.map(node => node.mark(insertion.addToSet(node.marks)))]);
  tr.replace(step.from, step.to, new Slice(replacement, 0, 0));
  const caret = inserted.length || state.selection.empty && state.selection.from === step.from
    ? step.from + replacement.size : step.from;
  tr.setSelection(TextSelection.create(tr.doc, caret));
  if (transaction.getMeta('composition') !== undefined) tr.setMeta('composition', transaction.getMeta('composition'));
  tr.setMeta(reviewMeta, true);
  return tr.scrollIntoView();
}

/** Put the paragraph at `pos` back in the list, or the plain text, it came from. */
function restoreList(tr: Transform, pos: number, membership: ListMembership | null) {
  const paragraph = tr.doc.nodeAt(pos)!;
  const $pos = tr.doc.resolve(pos);
  const make = (target: ListMembership) => schema.nodes[target.type].create(
    { listStyle: target.listStyle, ...(target.type === 'ordered_list' && { order: target.order }) }, schema.nodes.list_item.create(null, paragraph));
  let at = pos;
  if ($pos.parent.type === schema.nodes.list_item) {
    if ($pos.parent.childCount > 1) return false;
    const list = $pos.node(-1);
    const index = $pos.index(-1);
    const start = $pos.before(-1);
    // The number of the removed item passes to the one after it.
    const part = (from: number, to: number) => list.type.create(
      list.type === schema.nodes.ordered_list ? { ...list.attrs, order: list.attrs.order + Math.min(from, index) } : list.attrs, list.content.content.slice(from, to));
    const pieces = [...(index ? [part(0, index)] : []), membership ? make(membership) : paragraph,
      ...(index + 1 < list.childCount ? [part(index + 1, list.childCount)] : [])];
    tr.replaceWith(start, start + list.nodeSize, pieces);
    at = start + (index ? pieces[0].nodeSize : 0);
  } else if (membership) tr.replaceWith(pos, pos + paragraph.nodeSize, make(membership));
  if (!membership) return true;
  for (const edge of [at + tr.doc.nodeAt(at)!.nodeSize, at]) {
    const { nodeBefore, nodeAfter } = tr.doc.resolve(edge);
    if (nodeBefore?.type === nodeAfter?.type && nodeBefore?.type === schema.nodes[membership.type] &&
        nodeBefore.attrs.listStyle === nodeAfter!.attrs.listStyle) tr.join(edge);
  }
  return true;
}

export function decideChanges(state: EditorState, accept: boolean, id?: string) {
  // Work backwards, and through contents before their container, so earlier positions stay valid.
  const ranges = pendingChanges(state.doc).filter(entry => !id || entry.change.id === id)
    .flatMap(entry => entry.ranges.map(range => ({ ...range, change: entry.change, kind: entry.change.kind })))
    .sort((a, b) => b.at - a.at);
  if (!ranges.length) return null;
  const tr = state.tr;
  // Text formatting moves no position. It goes first, before a decided paragraph break can join other text to it.
  for (const range of ranges) if (range.scope === 'text' && range.kind === 'formatting') {
    const mark = range.mark!;
    if (!accept) {
      if (!Array.isArray(mark.attrs.before)) return null;
      for (const type of formatting) tr.removeMark(range.from,range.to,schema.marks[type]);
      for (const prior of mark.attrs.before) tr.addMark(range.from,range.to,schema.markFromJSON(prior));
    }
    tr.removeMark(range.from,range.to,mark);
  }
  // A rejected paragraph style takes back the text formatting it supplied.
  if (!accept) for (const range of ranges) if (range.scope === 'paragraph') {
    const before = range.change.before as { style: string; text?: StyleText } | null;
    const paragraph = tr.doc.nodeAt(range.at)!;
    if (before?.text) paragraph.forEach((child, offset) => {
      if (!child.isText) return;
      const from = range.at + 1 + offset;
      const old = restoredText(child.marks.map(mark => mark.toJSON()), before.text!, paragraph.attrs.style, before.style);
      for (const type of formatting) tr.removeMark(from, from + child.nodeSize, schema.marks[type]);
      for (const prior of old) tr.addMark(from, from + child.nodeSize, schema.markFromJSON(prior));
    });
  }
  for (const range of ranges) {
    if (range.scope === 'text' && range.kind === 'formatting') continue;
    if (range.scope === 'row') {
      const pos = range.at;
      const row = tr.doc.nodeAt(pos);
      if (!row?.attrs.rowChange) return null;
      const $row = tr.doc.resolve(pos);
      if (accept !== (range.kind === 'deletion')) tr.setNodeMarkup(pos, undefined, { ...row.attrs, rowChange: null });
      else if ($row.parent.childCount > 1) tr.delete(pos, pos + row.nodeSize);
      else if ($row.node(-1).childCount > 1) tr.delete($row.before(), $row.after());
      else tr.replaceWith($row.before(), $row.after(), schema.nodes.paragraph.create());
    } else if (range.scope === 'break') {
      const resolved=tr.doc.resolve(range.at);
      if (resolved.parent.type!==schema.nodes.paragraph) return null;
      tr.setNodeMarkup(resolved.before(),undefined,{...resolved.parent.attrs,breakChange:null});
      if (accept === (range.kind==='deletion')) {
        const last=resolved.index(-1)===resolved.node(-1).childCount-1;
        const items=last && resolved.node(-1).type===schema.nodes.list_item;
        const seam=resolved.after()+(items?1:0);
        if (!canJoin(tr.doc,seam)) return null;
        const following=tr.doc.resolve(seam).nodeAfter;
        const next=items?following?.firstChild:following;
        if (next?.type!==schema.nodes.paragraph) return null;
        tr.join(seam,items?2:1);
        if (next.attrs.breakChange) tr.setNodeMarkup(resolved.before(),undefined,{...resolved.parent.attrs,breakChange:next.attrs.breakChange});
      }
    } else if (range.scope !== 'text') {
      const before = range.change.before as Record<string, unknown> | null;
      const node = range.at < 0 ? tr.doc : tr.doc.nodeAt(range.at);
      if (!node?.attrs.formatChange || (!accept && !before)) return null;
      if (range.at < 0) {
        if (!accept) tr.setDocAttribute('page', before!.page);
        tr.setDocAttribute('formatChange', null);
      } else {
        tr.setNodeMarkup(range.at, undefined, accept ? { ...node.attrs, formatChange: null } : restoredAttributes(node, before!));
        if (!accept && before!.list !== undefined && !restoreList(tr, range.at, before!.list as ListMembership | null)) return null;
      }
    } else if (accept === (range.kind === 'deletion')) tr.delete(range.from, range.to);
    else tr.removeMark(range.from, range.to, range.mark!);
  }
  // Another pending break may rely on the paragraph or list this decision would move.
  if (!structures(tr.doc).valid) return null;
  return tr.setMeta(reviewMeta, true);
}
