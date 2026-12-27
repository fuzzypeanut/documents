import type { Mark } from 'prosemirror-model';
import { attribute, child, children, descendants, notSupported } from './common';
import { sourceChange } from './review';
import type { ImportBudget } from './limits';

/** Attributes that carry decisions OpenDocument has no element for. Other editors may drop them on save. */
export const REVIEW_NS = 'urn:fuzzypeanut:documents:review:1';
const TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
export const extension = (node: Element, name: string) => node.getAttributeNS(REVIEW_NS, name) || undefined;

type TextChange = { mark: Mark; text: Element | null; beforeStyle?: string };
/** A decision about a paragraph, row, cell or page. `region` holds the previous state. */
export type StructureChange = { mark: Mark; scope: string; region: Element; used: boolean };

const isParagraph = (node: Element | null | undefined): node is Element => !!node && (node.localName === 'p' || node.localName === 'h');
function nextParagraph(node: Element) {
  const next = node.nextElementSibling;
  if (next) return isParagraph(next) ? next : null;
  const item = node.parentElement?.localName === 'list-item' ? node.parentElement.nextElementSibling : null;
  return item?.localName === 'list-item' && isParagraph(item.firstElementChild) ? item.firstElementChild : null;
}
const isEmpty = (node: Element) => !node.childNodes.length;

/**
 * Read the tracked changes of an OpenDocument body. A change that crosses paragraphs becomes one text change
 * in each paragraph and one change for each paragraph break, which is how the editor and Word store it.
 */
export function readTrackedChanges(body: Element, warnings: Set<string>, budget: ImportBudget) {
  const changes = new Map<string, TextChange>();
  const structures = new Map<string, StructureChange>();
  const breaks = new Map<Element, Mark>();
  const registry = child(body, 'tracked-changes');
  if (attribute(registry, 'protection-key')) return notSupported('protected tracked changes');
  const deleted = new Map<string, Element[]>();
  for (const region of children(registry)) {
    const id = attribute(region, 'id');
    const revision = children(region)[0];
    const type = revision?.localName;
    if (region.localName !== 'changed-region' || !id || changes.has(id) || structures.has(id) || changes.size + structures.size >= 1024 ||
        children(region).length !== 1 || !['insertion', 'deletion', 'format-change'].includes(type)) return notSupported('unsupported OpenDocument tracked changes');
    const meta = child(revision, 'change-info');
    const mark = sourceChange(type === 'format-change' ? 'formatting' : type as 'insertion' | 'deletion',
      child(meta, 'creator')?.textContent ?? '', child(meta, 'date')?.textContent ?? '');
    const content = children(revision).filter(el => el !== meta);
    const scope = extension(revision, 'scope');
    if (scope) {
      if (content.length || !['row', 'cell', 'paragraph', 'page'].includes(scope)) return notSupported('unsupported OpenDocument tracked changes');
      structures.set(id, { mark, scope, region: revision, used: false });
      continue;
    }
    const paragraphs = content.flatMap(el => el.localName === 'list' ? children(el).flatMap(item => children(item)) : [el]);
    if ((type !== 'deletion' && content.length) || (type === 'deletion' && !paragraphs.length) || paragraphs.some(p => !isParagraph(p) ||
        children(p).some(el => !['span', 's'].includes(el.localName)))) return notSupported('tracked structural or non-text OpenDocument changes');
    if (content.some(el => el.localName === 'list')) paragraphs[0].setAttributeNS(REVIEW_NS, 'fp:items', 'true');
    deleted.set(id, paragraphs);
    changes.set(id, { mark, text: paragraphs[0] ?? null, beforeStyle: extension(revision, 'before-style') });
  }

  const occurrences = new Map<string, Element[]>();
  for (const tag of ['change-start', 'change-end', 'change']) for (const element of descendants(body, tag)) {
    const id = attribute(element, 'change-id') ?? '';
    // These markers only make a paragraph decision visible in other editors.
    if (structures.get(id)?.scope === 'paragraph') { element.remove(); continue; }
    if (!changes.has(id) || !isParagraph(element.parentElement)) return notSupported('tracked changes outside paragraph text');
    const seen = occurrences.get(id) ?? [];
    // A change has one marker or a pair of them.
    if (seen.push(element) > 2) return notSupported('unpaired or complex OpenDocument tracked changes');
    occurrences.set(id, seen);
  }

  let sequence = 0;
  const marker = (name: string, id: string) => {
    const node = body.ownerDocument.createElementNS(TEXT, 'text:' + name);
    node.setAttributeNS(TEXT, 'text:change-id', id);
    return node;
  };
  const derive = (source: Mark) => sourceChange(source.attrs.kind, source.attrs.source ?? '', source.attrs.time ? new Date(source.attrs.time).toISOString() : '', source.attrs.before);
  const extra = (change: TextChange, text: Element | null = null) => {
    const id = 'fp-part-' + (++sequence);
    changes.set(id, { ...change, mark: derive(change.mark), text });
    return id;
  };
  let divided = false;
  for (const [id, change] of [...changes]) {
    budget.check();
    const spans = occurrences.get(id) ?? [];
    const kind = change.mark.attrs.kind;
    if (kind === 'deletion') {
      const paragraphs = deleted.get(id)!;
      if (spans.length !== 1 || spans[0].localName !== 'change') return notSupported('unpaired or complex OpenDocument tracked changes');
      if (paragraphs.length === 1) continue;
      const point = spans[0];
      let current: Element = point.parentElement!;
      const trailing = breaks.get(current);
      const rest: Node[] = [];
      while (point.nextSibling) { rest.push(point.nextSibling); point.nextSibling.remove(); }
      if (isEmpty(paragraphs[0])) point.remove();
      else divided = true;
      const items = extension(paragraphs[0], 'items') && current.parentElement?.localName === 'list-item';
      for (const paragraph of paragraphs.slice(1)) {
        const next = paragraph.cloneNode(false) as Element;
        if (!isEmpty(paragraph)) { next.append(marker('change', extra(change, paragraph))); divided = true; }
        breaks.set(current, derive(change.mark));
        if (items) {
          const item = current.parentElement!.cloneNode(false) as Element;
          const following: Element[] = [];
          while (current.nextElementSibling) { following.push(current.nextElementSibling); current.nextElementSibling.remove(); }
          item.append(next, ...following);
          current.parentElement!.after(item);
        } else current.after(next);
        current = next;
      }
      // A break that was already pending after the original paragraph now follows its last part.
      if (trailing) breaks.set(current, trailing);
      current.append(...rest);
      continue;
    }
    const [start, end] = spans;
    if (spans.length !== 2 || start.localName !== 'change-start' || end.localName !== 'change-end' ||
        !(start.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING)) return notSupported('unpaired or complex OpenDocument tracked changes');
    const target = end.parentElement!;
    let current: Element = start.parentElement!;
    if (current === target) continue;
    let opening: Element | null = start;
    for (let count = 0; current !== target; count++) {
      const next = nextParagraph(current);
      if (!next || count > 1000) return notSupported('a tracked change across a table or section');
      if (kind !== 'formatting') {
        if (breaks.has(current)) return notSupported('overlapping OpenDocument paragraph changes');
        breaks.set(current, derive(change.mark));
      }
      if (opening) {
        if (opening.nextSibling) { current.append(marker('change-end', attribute(opening, 'change-id')!)); divided = true; } else opening.remove();
      }
      current = next;
      const first: ChildNode | null = current.firstChild;
      if (current === target && first === end) { end.remove(); opening = null; } else if (first) {
        const part = extra(change);
        opening = marker('change-start', part);
        first.before(opening);
        if (current === target) end.setAttributeNS(TEXT, 'text:change-id', part);
      } else opening = null;
    }
  }
  if (divided) warnings.add('A tracked change that crosses paragraphs opens as separate text and paragraph break decisions.');
  registry?.remove();
  return { changes, structures, breaks };
}
