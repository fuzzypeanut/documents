import { attribute, child, children, descendants } from './common';

export const FIELD_TEXT = 'Dates, cross-references and other fields keep the text they show now. It no longer updates.';
export const CONTENTS_TEXT = 'A table of contents keeps the entries and page numbers it shows now. It no longer updates.';
export const INTERNAL_LINK = 'Links to a place in the same document become plain text.';

/** Fields that show one short text. Forms and indexes are more than that. */
const SHOWN = new Set(['DATE', 'TIME', 'CREATEDATE', 'SAVEDATE', 'PRINTDATE', 'REF', 'PAGEREF', 'NOTEREF', 'STYLEREF', 'SEQ', 'PAGE', 'NUMPAGES', 'SECTION', 'SECTIONPAGES',
  'AUTHOR', 'TITLE', 'SUBJECT', 'KEYWORDS', 'COMMENTS', 'FILENAME', 'DOCPROPERTY', 'LASTSAVEDBY', 'USERNAME', 'USERINITIALS', 'NUMWORDS', 'NUMCHARS', '=']);
/** The same fields in OpenDocument. */
export const ODF_FIELDS = new Set(['date', 'time', 'page-number', 'page-count', 'page-continuation', 'chapter', 'file-name', 'sequence', 'sequence-ref', 'bookmark-ref', 'reference-ref', 'note-ref',
  'author-name', 'author-initials', 'title', 'subject', 'keywords', 'description', 'initial-creator', 'creator', 'creation-date', 'creation-time', 'modification-date', 'modification-time',
  'print-date', 'print-time', 'editing-cycles', 'editing-duration', 'paragraph-count', 'word-count', 'character-count', 'table-count', 'image-count', 'user-defined'].map(name => 'text:' + name));
/** Places that a link or a cross-reference can point to. They show nothing. */
export const ODF_PLACES = new Set(['bookmark', 'bookmark-start', 'bookmark-end', 'reference-mark', 'reference-mark-start', 'reference-mark-end'].map(name => 'text:' + name));

/** Lists of headings, pictures or tables with their pages. */
export const ODF_CONTENTS = new Set(['table-of-content', 'illustration-index', 'table-index', 'object-index', 'user-index'].map(name => 'text:' + name));

const plain = (code: string) => {
  const [name = '', ...rest] = code.trim().split(/\s+/);
  return SHOWN.has(name.startsWith('=') ? '=' : name.toUpperCase()) || (name.toUpperCase() === 'HYPERLINK' && rest[0] === '\\l');
};

/** Leave the entries of a Word table of contents as paragraphs. It is a field over many of them, often in a box of its own. */
export function keepContents(root: Element) {
  let kept = false;
  for (const box of descendants(root, 'sdt')) {
    if (attribute(child(child(child(box, 'sdtPr'), 'docPartObj'), 'docPartGallery'), 'val') !== 'Table of Contents' || !['body', 'tc'].includes(box.parentElement?.localName ?? '')) continue;
    box.replaceWith(...Array.from(child(box, 'sdtContent')?.childNodes ?? []));
    kept = true;
  }
  const open: { parts: Element[]; code: string; separate?: Element }[] = [];
  for (const part of descendants(root, '*').filter(el => el.localName === 'fldChar' || el.localName === 'instrText')) {
    const kind = attribute(part, 'fldCharType');
    if (kind === 'begin') open.push({ parts: [], code: '' });
    const field = open.at(-1);
    if (!field) break;
    field.parts.push(part);
    if (part.localName === 'instrText') field.code += part.textContent;
    else if (kind === 'separate') field.separate = part;
    else if (kind === 'end') {
      open.pop();
      if (!field.separate || !/^\s*TOC\b/i.test(field.code)) continue;
      const [first, last, end] = [field.parts[0], field.separate, part].map(item => item.parentElement!);
      const code = children(first.parentElement).slice(children(first.parentElement).indexOf(first), children(first.parentElement).indexOf(last) + 1);
      // Anything else inside the code would show up as text of the document.
      if ([first, last, end].some(run => run.parentElement?.localName !== 'p') || !code.length ||
        code.some(run => run.localName !== 'r' || children(run).some(el => !['rPr', 'instrText', 'fldChar'].includes(el.localName)))) continue;
      for (const item of field.parts) item.remove();
      kept = true;
    }
  }
  return kept;
}

/** Leave the text of simple Word fields in the paragraph. Other fields stay, and the import refuses them. */
export function keepFieldText(root: Element) {
  let kept = false;
  for (const field of descendants(root, 'fldSimple')) {
    if (!plain(attribute(field, 'instr') ?? '') || !children(field).length || children(field).some(el => el.localName !== 'r')) continue;
    field.replaceWith(...Array.from(field.childNodes));
    kept = true;
  }
  for (const paragraph of new Set(descendants(root, 'fldChar').map(mark => mark.parentElement?.closest('p') ?? null))) {
    if (!paragraph) continue;
    const drop: Element[] = [], open: { code: string; result: boolean }[] = [];
    let fits = true;
    const items = children(paragraph).flatMap(el => el.localName === 'hyperlink' ? children(el) : [el]);
    // Changed text inside a code would show up as text of the document.
    for (const item of items) {
      if (['ins', 'del'].includes(item.localName) && open.some(outer => !outer.result)) fits = false;
      if (item.localName !== 'r') continue;
      for (const part of children(item)) {
        const field = open.at(-1);
        if (part.localName === 'fldChar') {
          drop.push(part);
          const kind = attribute(part, 'fldCharType');
          if (kind === 'begin' && children(part).every(el => el.localName === 'fldData')) open.push({ code: '', result: false });
          else if (kind === 'separate' && field && !field.result && plain(field.code)) field.result = true;
          else if (kind === 'end' && field?.result) open.pop();
          else fits = false;
        } else if (part.localName === 'instrText') {
          drop.push(part);
          if (field && !field.result) field.code += part.textContent;
          else fits = false;
        } else if (part.localName !== 'rPr' && open.some(outer => !outer.result)) drop.push(part);
      }
    }
    if (!fits || open.length || descendants(paragraph, 'fldChar').some(mark => !drop.includes(mark))) continue;
    for (const part of drop) part.remove();
    kept = true;
  }
  return kept;
}

const SYMBOLS: Record<string, Record<string, string>> = {
  wingdings: { '4a': '☺', '4c': '☹', '6c': '●', '6e': '■', '6f': '□', '71': '❑', '76': '❖', a7: '▪', a8: '◻', d8: '➢', df: '←', e0: '→', e1: '↑', e2: '↓', e8: '➔', ef: '⇦', f0: '⇨', f3: '⬄', fb: '✗', fc: '✓', fd: '☒', fe: '☑' },
  symbol: { a3: '≤', a5: '∞', ab: '↔', ac: '←', ad: '↑', ae: '→', af: '↓', b0: '°', b1: '±', b2: '″', b3: '≥', b4: '×', b7: '•', b8: '÷', b9: '≠', ba: '≡', bb: '≈', bc: '…', d6: '√', d7: '⋅', db: '⇔', de: '⇒', e5: '∑', f2: '∫' },
};
// The Symbol font has Greek letters in the place of Latin ones.
const GREEK = 'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ';
for (const [index, letter] of Array.from(GREEK).entries()) SYMBOLS.symbol[(0x41 + index).toString(16)] = letter;
for (const [index, letter] of Array.from('αβχδεφγηιϕκλμνοπθρστυϖωξψζ').entries()) SYMBOLS.symbol[(0x61 + index).toString(16)] = letter;

/** The character that a Word symbol shows, when a common font has it. */
export function symbolText(symbol: Element) {
  const code = parseInt(attribute(symbol, 'char') ?? '', 16), font = (attribute(symbol, 'font') ?? '').toLowerCase();
  if (font in SYMBOLS) return SYMBOLS[font][(code & 0xff).toString(16)];
  return code >= 0x20 && code < 0xd800 ? String.fromCharCode(code) : undefined;
}
