import { Transform } from 'prosemirror-transform';
import type { Node as PMNode, ResolvedPos } from 'prosemirror-model';
import { docFromJSON, docToJSON, newId, type CommentThread } from '../../model/document';
import { schema } from '../../model/schema';
import { notSupported } from './common';
import { checkUpload } from './limits';

const tag = 'office-comment:';
type Edge = 'start' | 'end';
export const commentMarker = (edge: Edge, id: string) =>
  schema.text('\u200b', [schema.mark('comment', { id: tag + edge + ':' + id })]);

export function marker(node: PMNode) {
  if (!node.isText || node.text !== '\u200b') return undefined;
  const match = node.marks.map(mark => /^office-comment:(start|end):([\w.-]+)$/.exec(mark.attrs.id ?? '')).find(Boolean);
  return match ? { edge: match[1] as Edge, id: match[2] } : undefined;
}

/** Marks a comment that has a place but no text. */
export const commentPoint = (id: string) => [commentMarker('start', id), commentMarker('end', id)];

/** The word before a place in a paragraph, or else the one after it. */
function wordAt($at: ResolvedPos) {
  const text = $at.parent.textBetween(0, $at.parent.content.size, undefined, ' '), offset = $at.parentOffset;
  // A search for the last word from the start of a long paragraph takes seconds. 100 characters have at most 200 units.
  const earlier = text.slice(0, offset).trimEnd(), skipped = Math.max(0, earlier.length - 200);
  const before = /\S{1,100}$/u.exec(earlier.slice(skipped)), after = /\S{1,100}/u.exec(text.slice(offset));
  const start = $at.start() + (before ? skipped + before.index : offset + (after?.index ?? 0));
  return [start, start + (before ?? after ?? [''])[0].length];
}

export type OfficeNote = { body: string; author: string; date: string; parent?: string; resolved?: boolean };

export function readNotes(doc: PMNode, notes: Map<string, OfficeNote>) {
  const ranges = new Map<string, { start?: number; end?: number; point?: boolean }>();
  const transform = new Transform(doc);
  const removals: number[] = [];
  doc.descendants((node, position) => {
    const point = marker(node);
    if (!point) return;
    const range = ranges.get(point.id) ?? {};
    if (range[point.edge] !== undefined) notSupported('duplicate Office comment anchors');
    range[point.edge] = position;
    // Both marks side by side.
    range.point = range.start !== undefined && range.end === range.start + 1;
    ranges.set(point.id, range);
    removals.push(position);
  });
  if (notes.size > 100 || [...ranges.keys()].some(id => !notes.has(id))) return notSupported('missing or excessive Office comment anchors');
  for (const position of removals.reverse()) transform.delete(position, position + 1);
  const comments: CommentThread[] = [];
  const roots = new Map<string, CommentThread>();
  const bodyOf = (note: OfficeNote) => {
    const label = [note.author, note.date].filter(Boolean).join(' · ');
    const body = label ? '[' + label + ']\n' + note.body : note.body;
    if (!note.body.trim() || new TextEncoder().encode(body).length > 8000) return notSupported('an empty or oversized comment');
    return body;
  };
  for (const [id, note] of notes) {
    if (note.parent) continue;
    const range = ranges.get(id);
    if (!range || range.start === undefined || range.end === undefined) return notSupported('unanchored Office comments');
    const [from, to] = range.point ? wordAt(transform.doc.resolve(transform.mapping.map(range.start))) : [transform.mapping.map(range.start), transform.mapping.map(range.end)];
    const quote = transform.doc.textBetween(from, to, ' ').trim();
    if (!quote || from >= to || new TextEncoder().encode(quote).length > 800) {
      return notSupported('an empty or oversized Office comment anchor');
    }
    const thread: CommentThread = { id: newId('c'), quote, anchor: { from, to }, authorId: '', authorName: '',
      body: bodyOf(note), createdAt: 0, resolved: !!note.resolved, replies: [] };
    comments.push(thread);
    roots.set(id, thread);
  }
  for (const [id, note] of notes) {
    if (!note.parent) continue;
    const parent = roots.get(note.parent);
    if (!parent || parent.replies.length >= 40) return notSupported('nested, orphaned or excessive Office replies');
    const range = ranges.get(id);
    if (range && !range.point && (range.start === undefined || range.end === undefined ||
      transform.mapping.map(range.start) !== parent.anchor!.from || transform.mapping.map(range.end) !== parent.anchor!.to)) {
      return notSupported('a reply with a different anchor');
    }
    parent.replies.push({id:newId('r'), authorId:'', authorName:'', createdAt:0, body:bodyOf(note)});
  }
  const content = docToJSON(transform.doc);
  docFromJSON(content);
  checkUpload(content, comments);
  return { content, comments };
}

export function markNotes(doc: PMNode, comments: CommentThread[]) {
  if (comments.reduce((n,c) => n + 1 + c.replies.length, 0) > 100 || comments.some(c => c.replies.length > 40)) {
    return notSupported('too many Office comments or replies');
  }
  const points: { position: number; edge: Edge; id: string }[] = [];
  for (const [index, comment] of comments.entries()) {
    if (!comment.anchor) return notSupported('an unanchored comment');
    const { from, to } = comment.anchor;
    if (from < 1 || to > doc.content.size || from >= to ||
      !doc.resolve(from).parent.inlineContent || !doc.resolve(to).parent.inlineContent ||
      !doc.textBetween(from, to, ' ').trim()) return notSupported('an invalid comment anchor');
    points.push({ position: from, edge: 'start', id: String(index) }, { position: to, edge: 'end', id: String(index) });
  }
  const transform = new Transform(doc);
  for (const point of points.sort((a, b) => b.position - a.position || (a.edge === 'end' ? 1 : -1))) {
    transform.insert(point.position, commentMarker(point.edge, point.id));
  }
  return transform.doc;
}
