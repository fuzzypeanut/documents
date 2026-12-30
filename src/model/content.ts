/**
 * Content of another application in a document (PRD 0101). One closed element: a change replaces its values as a whole.
 * A fixed element has a copy of the table or picture. A live one has no value of its source, not even its name.
 * validation.rs checks the same rules.
 */
import type { DOMOutputSpec, Node as PMNode } from 'prosemirror-model';
import {
  contentInterface, contentLabel, contentLimits, contentMajor, contentPicture, contentReference, contentTable,
  type Content, type ContentPicture, type ContentTable,
} from '../../../sdk-typescript/src/content';

export const CONTENT_NODE = 'inserted_content';

export interface InsertedContent {
  interface: typeof contentInterface;
  major: typeof contentMajor;
  /** The application that provides it, and what it was called. */
  provider: string;
  source: string;
  reference: string;
  live: boolean;
  /** Describes the content. In a live element the member wrote it. */
  alt: string;
  /** In CSS pixels. Null for the natural size. */
  width: number | null;
  name: string | null;
  takenAt: string | null;
  /** The source had changed since `takenAt` when the copy was taken. */
  outdated: boolean;
  table: ContentTable | null;
  picture: ContentPicture | null;
}

const FIELDS = ['interface', 'major', 'provider', 'source', 'reference', 'live', 'alt', 'width', 'name', 'takenAt', 'outdated', 'table', 'picture'] as const;
export const contentAttrs = Object.fromEntries(FIELDS.map((field) => [field,
  field === 'interface' ? { default: contentInterface } : field === 'major' ? { default: contentMajor } :
  field === 'live' || field === 'outdated' ? { default: false } :
  ['width', 'name', 'takenAt', 'table', 'picture'].includes(field) ? { default: null } : {}]));

/** A member adds elements up to the limit of the contract. Several members can add at once, so a document may hold a few more. */
export const MAX_CONTENTS = contentLimits.elements + 10;

export function countContents(doc: PMNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type.name === CONTENT_NODE) count++;
    return !node.isTextblock;
  });
  return count;
}

/** Whether an edit takes the document over the limit. */
export function tooManyContents(before: PMNode, after: PMNode, limit: number): boolean {
  if (before === after) return false;
  const count = countContents(after);
  return count > limit && count > countContents(before);
}

export const MIN_CONTENT_WIDTH = 40, MAX_CONTENT_WIDTH = 2000;

/** The element with nothing but its own fields, or null if it breaks a rule. */
export function insertedContent(value: unknown): InsertedContent | null {
  if (!value || typeof value !== 'object') return null;
  const given = value as Record<string, unknown>;
  if (Object.keys(given).some((key) => !(FIELDS as readonly string[]).includes(key))) return null;
  const { interface: id = contentInterface, major = contentMajor, provider, reference, live = false, alt, width = null, outdated = false, name = null, takenAt = null } = given;
  const source = contentLabel(given.source);
  if (id !== contentInterface || major !== contentMajor || !source || !contentReference(reference)) return null;
  if (typeof provider !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(provider)) return null;
  if (typeof alt !== 'string' || !alt.trim() || [...alt].length > contentLimits.description || /[\0-\x09\x0b-\x1f\x7f-\x9f]|\p{Cs}/u.test(alt)) return null;
  if (typeof live !== 'boolean' || typeof outdated !== 'boolean') return null;
  if (width !== null && !(typeof width === 'number' && width >= MIN_CONTENT_WIDTH && width <= MAX_CONTENT_WIDTH)) return null;
  const element = { interface: contentInterface, major: contentMajor, provider, source, reference, live, alt, width };
  if (live) {
    if (outdated || [name, takenAt, given.table, given.picture].some((field) => field != null)) return null;
    return { ...element, name: null, takenAt: null, outdated: false, table: null, picture: null };
  }
  const label = contentLabel(name);
  if (!label || typeof takenAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(takenAt) || Number.isNaN(Date.parse(takenAt))) return null;
  const table = given.table == null ? null : contentTable(given.table);
  const picture = given.picture == null ? null : contentPicture(given.picture);
  if (table === undefined || picture === undefined || !table === !picture) return null;
  return { ...element, name: label, takenAt, outdated, table, picture };
}

/** The copy that a fixed element keeps of an answer of the provider. */
export function fixedCopy(content: Content): Pick<InsertedContent, 'live' | 'name' | 'takenAt' | 'outdated' | 'table' | 'picture'> {
  const { name, takenAt, outdated } = content;
  return { live: false, name, takenAt, outdated, table: content.kind === 'table' ? content.table : null, picture: content.kind === 'picture' ? content.picture : null };
}

export const pictureSource = (picture: ContentPicture) => 'data:image/png;base64,' + picture.png;
/** The size of a picture on the page before the page limits it. */
export const pictureWidth = (picture: ContentPicture, width: number | null) => width ?? Math.max(1, Math.round(picture.width / picture.scale));

type Shown = Pick<InsertedContent, 'table' | 'picture'>;
/** The name for a screen reader. */
export function contentName({ source, live, alt }: InsertedContent, shown: Shown & { name: string | null }): string {
  const kind = shown.table ? 'Table' : shown.picture ? 'Picture' : 'Content';
  return `${live ? 'Live ' + kind.toLowerCase() : kind} from ${source}: ${shown.name ?? alt}`;
}

/** Cells as text with a tab between them, as programs exchange tables. */
export function tableText(table: ContentTable): string {
  return table.rows.map((row) => row.map((cell) => cell.text.replace(/[\t\n]+/g, ' ')).join('\t')).join('\n');
}

export function tableSpec(table: ContentTable): DOMOutputSpec {
  return ['table', { class: 'fp-content-table' }, ['tbody', ...table.rows.map((row): DOMOutputSpec => ['tr', ...row.map((cell): DOMOutputSpec => {
    let inside: unknown[] = cell.text.split('\n').flatMap((line, i) => (i ? [['br'], line] : [line])).filter((part) => part !== '');
    if (cell.italic) inside = [['em', ...inside]];
    if (cell.bold) inside = [['strong', ...inside]];
    return [cell.header ? 'th' : 'td', {
      scope: cell.header === 'column' ? 'col' : cell.header, style: cell.align && `text-align:${cell.align}`,
      colspan: cell.colspan, rowspan: cell.rowspan,
    }, ...inside] as unknown as DOMOutputSpec;
  })] as unknown as DOMOutputSpec)] as unknown as DOMOutputSpec];
}

const MARK = 'data-fp-content';
/**
 * For the clipboard and other programs. They get the table or the picture, and only the description of a live element.
 * Documents finds the whole element in the attribute.
 */
export function contentSpec(node: PMNode): DOMOutputSpec {
  const element = node.attrs as InsertedContent;
  const { picture } = element;
  const attrs = { [MARK]: JSON.stringify({ ...element, picture: picture && { ...picture, png: '' } }) };
  if (element.table) return ['div', attrs, tableSpec(element.table)];
  if (picture) return ['div', attrs, ['img', { src: pictureSource(picture), alt: element.alt, width: String(pictureWidth(picture, element.width)) }]];
  return ['p', attrs, element.alt];
}

export const contentRule = {
  tag: `[${MARK}]`,
  priority: 100,
  getAttrs(dom: HTMLElement): InsertedContent | false {
    try {
      const element = JSON.parse(dom.getAttribute(MARK)!);
      if (element.picture) element.picture.png = dom.querySelector('img')?.getAttribute('src')?.replace(/^data:image\/png;base64,/, '');
      return insertedContent(element) ?? false;
    } catch {
      return false;
    }
  },
};
