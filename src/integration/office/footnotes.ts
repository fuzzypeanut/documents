import { attribute, child, children, descendants, notSupported, packagePath, xml, type Package } from './common';

export const NOTES_AT_END = 'Footnotes and endnotes become numbered text under a heading at the end of the document.';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const RELATION = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
const STYLE = 'urn:oasis:names:tc:opendocument:xmlns:style:1.0';
const KINDS = ['footnote', 'endnote'] as const;

const HEADINGS: Record<string, string> = { de: 'Anmerkungen', es: 'Notas', pt: 'Notas', it: 'Note', nl: 'Noten', pl: 'Przypisy', sv: 'Noter', da: 'Noter', nb: 'Noter', no: 'Noter', cs: 'Poznámky', sk: 'Poznámky' };
const headingIn = (language: string | undefined) => HEADINGS[(language ?? '').toLowerCase().split('-')[0]] ?? 'Notes';

/** Notes that start again on each page can have the same number. Together at the end they need numbers of their own. */
const distinct = (labels: string[]) => labels.every(Boolean) && new Set(labels).size === labels.length ? labels : labels.map((_, index) => String(index + 1));

function wordNumber(format: string | undefined, number: number): string {
  if (format === 'upperRoman' || format === 'upperLetter') return wordNumber(format.replace('upper', 'lower'), number).toUpperCase();
  if (format === 'lowerLetter') return String.fromCharCode(97 + (number - 1) % 26).repeat(Math.ceil(number / 26));
  if (format !== 'lowerRoman') return String(number);
  let left = number, text = '';
  for (const [value, digits] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']] as const)
    for (; left >= value; left -= value) text += digits;
  return text;
}

/** Move the notes of a Word document to its end, before anything else reads it. Their links join those of the document. */
export async function placeWordNotes(zip: Package, root: Element, body: Element, relationships: Map<string | undefined, Element>, styles: Element | null) {
  const found = KINDS.flatMap(kind => descendants(root, kind + 'Reference').map(reference => ({ kind, reference })));
  if (!found.length) return false;
  const create = (name: string, value?: string) => {
    const element = root.ownerDocument.createElementNS(WORD, 'w:' + name);
    if (value !== undefined) element.setAttributeNS(WORD, 'w:val', value);
    return element;
  };
  const textRun = (text: string, props?: Element, tag = 't') => {
    const run = create('r'), content = create(tag);
    content.textContent = text;
    run.append(...(props ? [props] : []), content);
    return run;
  };
  /** Put a raised number in the place of a mark, which can share its run with text. */
  const number = (mark: Element, label: string) => {
    const run = mark.parentElement;
    if (run?.localName !== 'r') return notSupported('an invalid Word footnote');
    const old = child(run, 'rPr'), props = (old?.cloneNode(true) ?? create('rPr')) as Element, rest = run.cloneNode(false) as Element;
    for (const name of ['rStyle', 'vertAlign']) child(props, name)?.remove();
    props.append(create('vertAlign', 'superscript'));
    if (old) rest.append(old.cloneNode(true));
    while (mark.nextSibling) rest.append(mark.nextSibling);
    run.after(textRun(label, props, run.parentElement?.localName === 'del' ? 'delText' : 't'), rest);
    mark.remove();
  };
  const settings = await xml(zip, 'word/settings.xml', true);
  const counts = { footnote: 0, endnote: 0 };
  const own = (reference: Element) => !['1', 'true', 'on'].includes(attribute(reference, 'customMarkFollows') ?? '');
  const labels = distinct(found.filter(({ reference }) => own(reference)).map(({ kind }) => {
    const sources = [child(body, 'sectPr'), settings].map(source => child(source, kind + 'Pr'));
    const setting = (name: string) => sources.map(source => attribute(child(source, name), 'val')).find(Boolean);
    const start = Number(setting('numStart') ?? 1);
    return wordNumber(setting('numFmt') ?? (kind === 'endnote' ? 'lowerRoman' : 'decimal'), (start > 0 && start <= 10_000 ? Math.floor(start) : 1) + counts[kind]++);
  }));
  const parts = new Map<string, Map<string | undefined, Element>>();
  for (const kind of new Set(found.map(({ kind }) => kind))) {
    const link = [...relationships.values()].find(item => attribute(item, 'Type')?.endsWith('/' + kind + 's'));
    if (!link) return notSupported('a missing Word footnote');
    const path = packagePath('word/', attribute(link, 'Target') ?? '');
    const part = await xml(zip, path);
    parts.set(kind, new Map(children(part, kind).filter(note => ['normal', undefined].includes(attribute(note, 'type'))).map(note => [attribute(note, 'id'), note])));
    for (const item of children(await xml(zip, path.replace(/[^/]+$/, name => '_rels/' + name + '.rels'), true), 'Relationship')) relationships.set(kind + ':' + attribute(item, 'Id'), item);
  }
  const title = create('p'), props = create('pPr');
  props.append(create('pStyle', attribute(children(styles, 'style').find(style => attribute(child(style, 'name'), 'val')?.toLowerCase() === 'heading 1') ?? null, 'styleId') ?? 'Heading1'));
  title.append(props, textRun(headingIn(attribute(child(child(child(child(styles, 'docDefaults'), 'rPrDefault'), 'rPr'), 'lang'), 'val'))));
  const moved = [title];
  for (const { kind, reference } of found) {
    const notes = parts.get(kind)!, id = attribute(reference, 'id'), note = notes.get(id);
    if (!note) return notSupported('a missing Word footnote');
    notes.delete(id);
    const content = children(note).map(element => root.ownerDocument.importNode(element, true));
    for (const element of content.flatMap(element => [element, ...descendants(element, '*')])) for (const item of Array.from(element.attributes))
      if (item.namespaceURI === RELATION) item.value = kind + ':' + item.value;
    const marks = content.flatMap(element => descendants(element, kind + 'Ref'));
    if (!own(reference)) reference.remove();
    else {
      const label = labels.shift()!;
      number(reference, label);
      for (const mark of marks) {
        // Writer puts a tab between the number and the text.
        const shown = descendants(mark.closest('p')!, '*').filter(el => el === mark || ['t', 'delText', 'tab'].includes(el.localName)), next = shown[shown.indexOf(mark) + 1];
        if (next?.localName === 'tab') {
          const space = create(next.closest('del') ? 'delText' : 't');
          space.textContent = ' ';
          next.replaceWith(space);
        }
        number(mark, label);
      }
      if (!marks.length) {
        if (content[0]?.localName !== 'p') content.unshift(create('p'));
        const start = child(content[0], 'pPr'), raised = create('rPr'), space = [textRun(label, raised), textRun(' ')];
        raised.append(create('vertAlign', 'superscript'));
        if (start) start.after(...space); else content[0].prepend(...space);
      }
    }
    moved.push(...content);
  }
  const end = child(body, 'sectPr');
  for (const element of moved) body.insertBefore(element, end);
  return true;
}

/** Move the notes of an OpenDocument text to its end, before anything else reads it. */
export function placeOdfNotes(content: Element, body: Element, styles: Element | null) {
  const found = descendants(body, 'note');
  if (!found.length) return false;
  if (found.some(note => descendants(note, 'note').length || note.closest('annotation'))) return notSupported('footnotes inside notes or comments');
  const create = (name: string, style?: string) => {
    const element = body.ownerDocument.createElementNS(TEXT, 'text:' + name);
    if (style) element.setAttributeNS(TEXT, 'text:style-name', style);
    return element;
  };
  const raised = 'FuzzyPeanut note';
  const definition = body.ownerDocument.createElementNS(STYLE, 'style:style'), look = body.ownerDocument.createElementNS(STYLE, 'style:text-properties');
  for (const [name, value] of [['name', raised], ['family', 'text']]) definition.setAttributeNS(STYLE, 'style:' + name, value);
  look.setAttributeNS(STYLE, 'style:text-position', 'super 58%');
  definition.append(look);
  content.prepend(definition);
  const notes = KINDS.flatMap(kind => found.filter(note => (attribute(note, 'note-class') === 'endnote') === (kind === 'endnote')));
  const labels = distinct(notes.map(note => child(note, 'note-citation')?.textContent?.trim() ?? ''));
  const title = create('h', 'Heading_20_1');
  title.setAttributeNS(TEXT, 'text:outline-level', '1');
  const language = descendants(styles ?? content, 'default-style').filter(style => attribute(style, 'family') === 'paragraph').map(style => attribute(child(style, 'text-properties'), 'language'))[0];
  title.textContent = headingIn(language);
  const moved = [title];
  for (const [index, note] of notes.entries()) {
    const parts = children(child(note, 'note-body'));
    if (parts[0]?.localName !== 'p') parts.unshift(create('p'));
    const label = create('span', raised);
    label.textContent = labels[index];
    note.replaceWith(label);
    parts[0].prepend(label.cloneNode(true), ' ');
    moved.push(...parts);
  }
  body.append(...moved);
  return true;
}
