import type { Mark, Node as PMNode } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import { docFromJSON, docToJSON, newId, type DocContentJSON } from '../../model/document';
import { schema } from '../../model/schema';
import type { ChangeKind } from '../../engine/review';
import { notSupported } from './common';
import { marker } from './notes';

export const importedActor = '00000000-0000-0000-0000-000000000000';

export function sourceChange(kind: ChangeKind, author = '', date = '', before: unknown[]|Record<string, unknown>|null=null) {
  const parsed = date ? Date.parse(date) : 0;
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 253_402_300_799_999) return notSupported('an invalid tracked-change date');
  const source = author.trim();
  if (new TextEncoder().encode(source).length > 256 || /[\u0000-\u001f\u007f]/.test(source))
    return notSupported('an invalid tracked-change author');
  return schema.marks.reviewChange.create({ id: newId('s'), actor: importedActor, kind, time: parsed, before, source: source || null });
}

export function attributeImportedReview(content: DocContentJSON, actor: string) {
  const doc = docFromJSON(content);
  const transform = new Transform(doc);
  const ids = new Map<string,string>();
  const claim = (change: Record<string, unknown>) => {
    const id = ids.get(change.id as string) ?? newId('s');
    ids.set(change.id as string, id);
    return { ...change, id, actor, source: change.source ?? 'Imported reviewer' };
  };
  if (doc.attrs.formatChange) transform.setDocAttribute('formatChange', claim(doc.attrs.formatChange));
  doc.descendants((node, position) => {
    const pending=(['rowChange','breakChange','formatChange'] as const).filter(field=>node.attrs[field]);
    if (pending.length) transform.setNodeMarkup(position,undefined,{...node.attrs,
      ...Object.fromEntries(pending.map(field=>[field,claim(node.attrs[field])]))});
    const mark = node.marks.find(mark => mark.type === schema.marks.reviewChange);
    if (!mark || !node.isText) return;
    let id = ids.get(mark.attrs.id);
    if (!id) { id = newId('s'); ids.set(mark.attrs.id, id); }
    transform.removeMark(position, position + node.nodeSize, mark);
    transform.addMark(position, position + node.nodeSize, mark.type.create({
      ...mark.attrs, id, actor,
      source: mark.attrs.source ?? (mark.attrs.actor === importedActor ? 'Imported reviewer' : mark.attrs.actor === actor ? null : mark.attrs.actor),
    }));
  });
  return transform.docChanged ? docToJSON(transform.doc) : content;
}

export function authorOf(mark: Mark) {
  return mark.attrs.source || mark.attrs.actor;
}

export function dateOf(mark: Mark) {
  return mark.attrs.time ? new Date(mark.attrs.time).toISOString() : '';
}

/** Keep one review decision across adjacent formatting runs, never across a block boundary. */
export function reviewRenderer(divisible = false) {
  const seen = new Set<string>();
  return (paragraph: PMNode, inline: (node: PMNode) => string, revision: (mark: Mark, runs: string) => string) => {
    let result = '';
    // Word can repeat one change on both sides of a comment anchor. Import joins the parts again.
    let last: string | undefined;
    for (let index = 0; index < paragraph.childCount;) {
      const node = paragraph.child(index++);
      const mark = node.marks.find(m => m.type === schema.marks.reviewChange);
      if (!mark) {
        if (!marker(node)) last = undefined;
        result += inline(node);
        continue;
      }
      if (seen.has(mark.attrs.id) && !(divisible && last === mark.attrs.id)) return notSupported('non-contiguous or cross-paragraph tracked changes');
      seen.add(mark.attrs.id);
      last = mark.attrs.id;
      let runs = '';
      for (let current = node;;) {
        if (!current.isText || /[\r\n\t]/.test(current.text!) || schema.marks.link.isInSet(current.marks))
          return notSupported('tracked hyperlinks, objects or line controls');
        runs += inline(current);
        if (index >= paragraph.childCount || !mark.isInSet(paragraph.child(index).marks)) break;
        current = paragraph.child(index++);
      }
      result += revision(mark, runs);
    }
    return result;
  };
}
