/**
 * What the Documents service stores. These are the rules of backend/validation.rs, and backend/stored-values.json has examples
 * that the tests of both sides read. The service refuses a whole edit when one value breaks a rule, and editing then stops.
 */
import { Fragment, Slice, type Attrs, type Mark, type Node as PMNode } from 'prosemirror-model';
import { Selection, type EditorState, type Transaction } from 'prosemirror-state';
import { AttrStep, ReplaceStep, type Step } from 'prosemirror-transform';
import { colorAllowed } from './input';
import { CONTENT_NODE } from './content';
import { PAPER_SIZES } from './page';
import { schema } from './schema';

const MAX_LEVELS = 48;
/** One request can hold 4,000,000 bytes. The connection sends at least one step in it. */
const MAX_STEP = 3_900_000;
const MAX_DOCUMENT = 24 * 1024 * 1024;
/** The base64 text of 15 MiB. */
export const MAX_PICTURE = 20 * 1024 * 1024;

const bytes = (text: string) => new TextEncoder().encode(text).length;
type Rule = (value: any) => boolean;
const text = (limit: number): Rule => value => typeof value === 'string' && !value.includes('\0') && value.length <= limit && bytes(value) <= limit;
const number = (least: number, most: number): Rule => value => typeof value === 'number' && value >= least && value <= most;
const whole = (least: number, most: number): Rule => value => Number.isInteger(value) && value >= least && value <= most;
const choice = (...values: unknown[]): Rule => value => values.includes(value);
const optional = (rule: Rule): Rule => value => value === null || rule(value);
const every = (rules: Record<string, Rule>): Rule => value => !!value && typeof value === 'object' &&
  Object.entries(value).every(([key, field]) => Object.hasOwn(rules, key) && rules[key](field));

/** The address as the service stores it. Null for others, such as an address that depends on the page it came from. */
export function linkAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const address = value.trim().replace(/^[a-z]+:/i, scheme => scheme.toLowerCase());
  return /^(?:#|https?:|mailto:|tel:)/.test(address) && !/\p{Cc}/u.test(address) && bytes(address) <= 2048 ? address : null;
}

/** A PNG of at most 15 MiB, 6000 pixels on each side and 16 million pixels. */
export function pictureStored(source: unknown): source is string {
  if (typeof source !== 'string' || source.length > MAX_PICTURE + 22) return false;
  const [, data] = /^data:image\/png;base64,([A-Za-z0-9+/]{32,}={0,2})$/.exec(source) ?? [];
  if (!data || data.length % 4) return false;
  const head = atob(data.slice(0, 32));
  if (!head.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')) return false;
  const [width, height] = [16, 20].map(at => [0, 1, 2, 3].reduce((sum, i) => sum * 256 + head.charCodeAt(at + i), 0));
  return width >= 1 && height >= 1 && width <= 6000 && height <= 6000 && width * height <= 16_000_000;
}

const color: Rule = value => colorAllowed(value) && !/^[A-Z]+\(/.test(value);
const page = every({
  size: value => Object.hasOwn(PAPER_SIZES, value), orientation: choice('portrait', 'landscape'), color,
  margins: every({ left: number(0, 1000), right: number(0, 1000), top: number(0, 1000), bottom: number(0, 1000) }),
});
const line = every({ left: text(1000), center: text(1000), right: text(1000) });
const length = optional(number(-2000, 2000));
const listStyle: Rule = value => typeof value === 'string' && /^[A-Za-z\d-]{0,32}$/.test(value);
const cell = {
  colspan: whole(1, 100), rowspan: whole(1, 100), background: optional(color),
  colwidth: optional(value => Array.isArray(value) && value.length <= 100 && value.every(number(1, 10_000))),
};
/** Review marks are not here: only the editor's own commands make them. */
const RULES: Record<string, Record<string, Rule>> = {
  doc: { page, headerFooter: every({ header: line, footer: line, firstHeader: line, firstFooter: line,
    differentFirstPage: choice(true, false), startNumber: whole(0, 100_000), headerMargin: number(0, 1000), footerMargin: number(0, 1000) }) },
  page_break: { section: optional(page) },
  paragraph: {
    style: choice('normal', 'title', 'subtitle', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'), align: choice(null, 'left', 'right', 'center', 'justify'),
    indent: length, firstIndent: length, rightIndent: length, spaceBefore: length, spaceAfter: length, lineHeight: optional(number(0.5, 10)),
  },
  image: {
    src: pictureStored, alt: optional(text(2048)), title: optional(text(2048)), wrap: choice('inline', 'left', 'right', 'block'),
    width: optional(number(1, 10_000)), height: optional(number(1, 10_000)),
  },
  bullet_list: { listStyle },
  ordered_list: { listStyle, order: whole(0, 100_000) },
  list_item: { checked: choice(true, false) },
  table_cell: cell,
  table_header: cell,
  link: { href: value => typeof value === 'string' && linkAddress(value) === value, title: optional(text(2048)) },
  fontFamily: { family: value => text(128)(value) && /^[\p{Alphabetic}\p{N} ._-]*$/u.test(value) },
  fontSize: { size: number(1, 400) },
  color: { color },
  highlight: { color },
};

/** Whether the service stores this value for an attribute of a node or a mark. */
export const valueStored = (kind: string, key: string, value: unknown) => RULES[kind]?.[key]?.(value) ?? true;

const wellFormed = (value: string) => !/[\0\p{Cs}]/u.test(value);

/** Attributes with every refused value changed to one that is stored, or null when there is none. */
function storedAttrs(kind: string, attrs: Attrs, spec: Attrs): Attrs | null {
  const result: Record<string, unknown> = { ...attrs };
  for (const [key, value] of Object.entries(attrs)) {
    // Pictures are converted, which takes time.
    if (valueStored(kind, key, value) || (kind === 'image' && key === 'src')) continue;
    if (key === 'href' && linkAddress(value)) result.href = linkAddress(value);
    else if ((key === 'alt' || key === 'title') && typeof value === 'string') {
      const clean = value.replace(/\0/g, '');
      result[key] = clean.slice(0, new TextEncoder().encodeInto(clean, new Uint8Array(2048)).read);
    } else if (spec[key]?.default !== undefined) {
      result[key] = spec[key].default;
      // The widths of a cell are those of its columns.
      if (key === 'colspan') result.colwidth = null;
    } else return null;
  }
  return result;
}

function storedMarks(marks: readonly Mark[], comments: boolean): Mark[] {
  return marks.flatMap(mark => {
    if (mark.type.name === 'comment' && !comments) return [];
    const attrs = storedAttrs(mark.type.name, mark.attrs, mark.type.spec.attrs ?? {});
    return attrs ? [mark.type.create(attrs)] : [];
  });
}

/** Foreign content as the service stores it, apart from its pictures. A refused link becomes text. */
export function storedContent(content: Fragment, comments = false): Fragment {
  const nodes: PMNode[] = [];
  content.forEach(node => {
    const marks = storedMarks(node.marks, comments);
    if (node.isText) {
      const value = node.text!.replace(/[\0\p{Cs}]/gu, '');
      if (value) nodes.push(schema.text(value, marks));
    } else {
      nodes.push(node.type.create(storedAttrs(node.type.name, node.attrs, node.type.spec.attrs ?? {}), storedContent(node.content, comments), marks));
    }
  });
  return Fragment.fromArray(nodes);
}

/** Levels from a node to its deepest text or mark. */
function levels(content: Fragment): number {
  let most = 0;
  content.forEach(node => { most = Math.max(most, 1 + Math.max(node.marks.length ? 1 : 0, levels(node.content))); });
  return most;
}

/** Pasted content as the service stores it at this depth. Content that is nested too deeply becomes plain paragraphs. */
export function storedSlice(slice: Slice, depth: number, comments = false): Slice {
  const content = storedContent(slice.content, comments);
  if (depth + levels(content) <= MAX_LEVELS) return new Slice(content, slice.openStart, slice.openEnd);
  const lines = content.textBetween(0, content.size, '\n', leaf => (leaf.type.name === 'hard_break' ? '\n' : '')).split('\n');
  return new Slice(Fragment.from(lines.map(value => schema.node('paragraph', null, value ? schema.text(value) : undefined))), 1, 1);
}

/** The part from `from` to `to` and everything around it. */
function nodeStored(node: PMNode, depth: number, from: number, to: number): boolean {
  const { name } = node.type;
  if (depth + (node.marks.length ? 1 : 0) > MAX_LEVELS || (node.isText && !wellFormed(node.text!)) ||
    !Object.entries(node.attrs).every(([key, value]) => valueStored(name, key, value)) ||
    !node.marks.every(mark => mark.type.name !== 'comment' && Object.entries(mark.attrs).every(([key, value]) => valueStored(mark.type.name, key, value)))) return false;
  let stored = true;
  node.forEach((child, offset) => {
    if (stored && offset < to && offset + child.nodeSize > from) stored = nodeStored(child, depth + 1, from - offset - 1, to - offset - 1);
  });
  return stored;
}

const stepSize = (step: Step) => bytes(JSON.stringify(step.toJSON()));

const isPicture = (node: PMNode) => node.type.name === 'image' || node.type.name === CONTENT_NODE;
function pictureAt(doc: PMNode, pos: number): boolean {
  const node = doc.nodeAt(pos);
  return !!node && isPicture(node);
}

/** What an edit without its pictures holds, valid also where content of other applications was the only block. */
function withoutPictures(content: Fragment): Fragment {
  const nodes: PMNode[] = [];
  let removed = false;
  content.forEach(node => {
    if (node.type.name === CONTENT_NODE) removed = true;
    else if (node.type.name !== 'image') nodes.push(node.isText ? node : node.copy(withoutPictures(node.content)));
  });
  return Fragment.fromArray(removed && !nodes.length ? [schema.node('paragraph')] : nodes);
}

/**
 * The same edit with a step for each picture and each content of another application where one step, or the step that takes it
 * back, would be too large for a request: several pictures pasted or deleted together, or an earlier version. Undo and Redo are
 * never divided. Their steps are small because the edit was, and the history counts them when edits of others arrive in between.
 */
export function inSmallSteps(state: EditorState, tr: Transaction): Transaction {
  if (tr.getMeta('history$')) return tr;
  const large = tr.steps.map((step, i) => step instanceof ReplaceStep && (stepSize(step) > MAX_STEP || (step.to > step.from && stepSize(step.invert(tr.docs[i])) > MAX_STEP)));
  // Backspace deletes one after the other, which is one Undo.
  const alone = tr.steps.map((step, i) => step instanceof ReplaceStep && step.to - step.from === 1 && !step.slice.size && pictureAt(tr.docs[i], step.from) && stepSize(step.invert(tr.docs[i])) > 100_000);
  if (!large.includes(true) && !alone.includes(true)) return tr;
  const next = state.tr;
  // The history joins steps that touch. This one changes nothing and stands between two pictures, so that they stay apart.
  const apart = (pos: number) => next.step(new AttrStep(pos, 'alt', next.doc.nodeAt(pos)!.attrs.alt));
  tr.steps.forEach((step, i) => {
    if (!large[i]) {
      if (alone[i]) apart((step as ReplaceStep).from);
      next.step(step);
      return;
    }
    const { from, slice } = step as ReplaceStep;
    let { to } = step as ReplaceStep;
    const pictures: number[] = [];
    next.doc.nodesBetween(from, to, (node, pos) => { if (isPicture(node)) pictures.push(pos); });
    for (const pos of pictures.reverse()) {
      apart(pos);
      // The only block of a table cell or a document leaves an empty paragraph, because every step must leave a valid document.
      const { parent } = next.doc.resolve(pos);
      const left = parent.childCount === 1 && !parent.inlineContent ? Fragment.from(schema.node('paragraph')) : Fragment.empty;
      next.step(new ReplaceStep(pos, pos + 1, new Slice(left, 0, 0)));
      to += left.size - 1;
    }
    next.step(new ReplaceStep(from, to, new Slice(withoutPictures(slice.content), slice.openStart, slice.openEnd)));
    slice.content.descendants((node, pos, parent, index) => {
      const at = from + pos - slice.openStart;
      if (!isPicture(node)) return;
      const { content } = parent ?? slice;
      let only = node.type.name === CONTENT_NODE && index === 0;
      if (only) content.forEach(other => { only &&= other.type.name === CONTENT_NODE; });
      next.step(new ReplaceStep(at, at + (only ? 2 : 0), new Slice(Fragment.from(node), 0, 0)));
      apart(at);
    });
  });
  Object.assign((next as unknown as { meta: object }).meta, (tr as unknown as { meta: object }).meta);
  next.setTime(tr.time).setSelection(Selection.fromJSON(next.doc, tr.selection.toJSON()));
  if (tr.storedMarks) next.setStoredMarks(tr.storedMarks);
  return tr.scrolledIntoView ? next.scrollIntoView() : next;
}

/** Why the service would refuse an edit of this member, or null. Only what the edit changed is checked. */
export function refusal(before: PMNode, after: PMNode, steps: readonly Step[]): 'size' | 'content' | null {
  let sent = 0;
  for (const step of steps) {
    const size = stepSize(step);
    if (size > MAX_STEP) return 'size';
    sent += size;
  }
  // Measuring the document takes time, so small edits go without.
  if (sent > 50_000 && bytes(JSON.stringify(after.toJSON())) > MAX_DOCUMENT) return 'size';
  const start = before.content.findDiffStart(after.content);
  let end = start ?? 0;
  if (start !== null) {
    const { a, b } = before.content.findDiffEnd(after.content)!;
    // Both searches can pass over the same repeated content.
    end = b + Math.max(0, start - Math.min(a, b));
  }
  return nodeStored(after, 0, start ?? 0, end) ? null : 'content';
}
