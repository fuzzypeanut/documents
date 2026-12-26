import { Fragment, Slice, type Mark, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { AddMarkStep, RemoveMarkStep, ReplaceStep, canJoin } from 'prosemirror-transform';
import { newId } from '../model/document';
import { schema } from '../model/schema';

export type ChangeKind = 'insertion' | 'deletion' | 'formatting';
export type Change = { id: string; actor: string; time: number; kind: ChangeKind; source?: string | null; before?: unknown[] | null };
type Range = { from: number; to: number; mark: Mark; boundary?: boolean; row?:number };

export function pendingChanges(doc: PMNode) {
  const changes = new Map<string, { change: Change; ranges: Range[] }>();
  doc.descendants((node, pos) => {
    if (node.type === schema.nodes.table_row && node.attrs.rowChange) {
      const change=node.attrs.rowChange as Change;
      const from=TextSelection.near(doc.resolve(pos+1)).from;
      changes.set(change.id,{change,ranges:[{from,to:from,mark:schema.marks.reviewChange.create(change),row:pos}]});
    }
    if (node.type === schema.nodes.paragraph && node.attrs.breakChange) {
      const change = node.attrs.breakChange as Change;
      const end = pos + node.nodeSize - 1;
      changes.set(change.id,{change,ranges:[{from:end,to:end,mark:schema.marks.reviewChange.create(change),boundary:true}]});
    }
    if (!node.isText) return;
    const mark = node.marks.find(item => item.type === schema.marks.reviewChange);
    if (!mark) return;
    const change = mark.attrs as Change;
    const entry = changes.get(change.id) ?? { change, ranges: [] };
    entry.ranges.push({ from: pos, to: pos + node.nodeSize, mark });
    changes.set(change.id, entry);
  });
  return [...changes.values()];
}

const tracked = (node: PMNode) => node.marks.find(mark => mark.type === schema.marks.reviewChange);
const reviewMeta = 'documents-review';
export const allowReviewDecision = (tr: Transaction) => tr.setMeta(reviewMeta, true);
export const unsupportedSuggestion = 'Suggesting supports text, paragraph breaks, single unmerged table rows and character formatting. Resolve any overlapping suggestions before editing.';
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
        transaction.docs[index].nodesBetween(from, to, (node,pos) => {
          if (node.attrs.breakChange && from<=pos+node.nodeSize-1 && to>=pos+node.nodeSize) blocked=true;
          if (tracked(node) || node.attrs.rowChange) blocked = true;
        });
      });
      if (blocked) return null;
    }
    return transaction;
  }
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) return suggestFormatting(state,transaction,actor);
  if (transaction.steps.length !== 1 || !(step instanceof ReplaceStep)) return null;
  const start=state.doc.resolve(step.from), end=state.doc.resolve(step.to);
  if (start.sameParent(end) && start.parent.type===schema.nodes.table && !step.slice.openStart && !step.slice.openEnd) {
    const table=start.parent;
    const insertion=step.from===step.to && step.slice.content.childCount===1;
    const row=insertion?step.slice.content.firstChild:start.nodeAfter;
    if (row?.type!==schema.nodes.table_row || row.attrs.rowChange ||
        (!insertion && (step.slice.size || step.to-step.from!==row.nodeSize))) return null;
    if (!table.content.content.some((other,index)=>!other.attrs.rowChange && (insertion || index!==start.index()))) return null;
    const unsupported=(candidate:PMNode)=>candidate.content.content.some(cell=>cell.attrs.rowspan!==1);
    if (unsupported(row)||table.content.content.some(unsupported)) return null;
    let nested=false;
    row.descendants(child=>{if (tracked(child)||child.attrs.breakChange||child.attrs.rowChange) nested=true;});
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

export function decideChanges(state: EditorState, accept: boolean, id?: string) {
  const ranges = pendingChanges(state.doc).filter(entry => !id || entry.change.id === id)
    .flatMap(entry => entry.ranges.map(range => ({ ...range, kind: entry.change.kind })))
    .sort((a, b) => b.from - a.from);
  if (!ranges.length) return null;
  const tr = state.tr;
  for (const range of ranges) {
    if (range.row!==undefined) {
      const pos=tr.mapping.map(range.row);
      const row=tr.doc.nodeAt(pos);
      if (!row?.attrs.rowChange || tr.doc.resolve(pos).parent.childCount<2) return null;
      if (accept === (range.kind==='deletion')) tr.delete(pos,pos+row.nodeSize);
      else tr.setNodeMarkup(pos,undefined,{...row.attrs,rowChange:null});
    } else if (range.boundary) {
      const position=tr.mapping.map(range.from);
      const resolved=tr.doc.resolve(position);
      if (resolved.parent.type!==schema.nodes.paragraph) return null;
      const after=resolved.after();
      tr.setNodeMarkup(resolved.before(),undefined,{...resolved.parent.attrs,breakChange:null});
      if (accept === (range.kind==='deletion')) {
        if (!canJoin(tr.doc,after)) return null;
        const next=tr.doc.resolve(after).nodeAfter;
        if (next?.type!==schema.nodes.paragraph) return null;
        tr.join(after);
        if (next.attrs.breakChange) tr.setNodeMarkup(resolved.before(),undefined,{...resolved.parent.attrs,breakChange:next.attrs.breakChange});
      }
    } else if (range.kind==='formatting') {
      if (!accept) {
        if (!Array.isArray(range.mark.attrs.before)) return null;
        for (const type of formatting) tr.removeMark(range.from,range.to,schema.marks[type]);
        for (const prior of range.mark.attrs.before) tr.addMark(range.from,range.to,schema.markFromJSON(prior));
      }
      tr.removeMark(range.from,range.to,range.mark);
    } else if (accept === (range.kind === 'deletion')) tr.delete(range.from, range.to);
    else tr.removeMark(range.from, range.to, range.mark);
  }
  return tr.setMeta(reviewMeta, true);
}
