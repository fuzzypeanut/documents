/**
 * Prepares HTML from the clipboard: cells from Spreadsheets, Excel or LibreOffice, tables from Word, pages. The markup is
 * foreign, so `inertMarkup` removes what could run or load first. What remains is written so that the schema finds it.
 */
import { DOMParser as PMDOMParser, type Fragment, type ParseOptions, type Schema } from 'prosemirror-model';
import { colorAllowed, inertMarkup } from '../model/input';
import { bitmap } from '../model/raster';

/** A stored cell can cover at most this many rows or columns. */
const MAX_SPAN = 100;
/** Points of `<font size>`. */
const FONT_SIZES = [7.5, 10, 12, 13.5, 18, 24, 36];
const BLOCKS = 'p,div,ul,ol,li,h1,h2,h3,h4,h5,h6,pre,blockquote,table,hr';

/**
 * The workspace's content security policy leaves the style of parsed markup empty. Set from here, the same declarations are
 * allowed, and without them the parser finds no formatting.
 */
function applyStyles(root: ParentNode) {
  for (const el of root.querySelectorAll<HTMLElement>('[style]')) if (!el.style.length) el.style.cssText = el.getAttribute('style')!;
}

export class StyledParser extends PMDOMParser {
  static for(schema: Schema) {
    return new StyledParser(schema, PMDOMParser.fromSchema(schema).rules);
  }
  parse(dom: Node, options?: ParseOptions) {
    applyStyles(dom as unknown as ParentNode);
    return super.parse(dom, options);
  }
  parseSlice(dom: Node, options?: ParseOptions) {
    applyStyles(dom as unknown as ParentNode);
    return super.parseSlice(dom, options);
  }
}

/** The formatting that Excel gives rows and cells through classes. */
function cellRules(html: string): Map<string, string> {
  const rules = new Map<string, string>();
  let left = 500_000;
  for (const [, css] of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    if ((left -= css.length) < 0) break;
    try {
      // A sheet that no document uses loads nothing, and replaceSync ignores @import.
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      for (const rule of sheet.cssRules) {
        if (!(rule instanceof CSSStyleRule)) continue;
        for (const selector of rule.selectorText.split(',')) {
          const name = selector.trim().toLowerCase();
          // LibreOffice Writer has rules for the paragraphs of cells. Only their alignment is of use here.
          if (/^t[dh] p$/.test(name) && rule.style.textAlign) rules.set(name.slice(0, 2), (rules.get(name.slice(0, 2)) ?? '') + ';text-align:' + rule.style.textAlign);
          else if (/^(?:tr|td|th|(?:tr|td|th)?\.[\w-]+)$/.test(name)) rules.set(name, (rules.get(name) ?? '') + ';' + rule.style.cssText);
        }
      }
    } catch {
      /* the table is still readable without its classes */
    }
  }
  return rules;
}

function prepareTables(root: DocumentFragment, rules: Map<string, string>) {
  // LibreOffice Writer aligns paragraphs with this old attribute, also outside tables.
  for (const block of root.querySelectorAll('p[align],h1[align],h2[align],h3[align],h4[align],h5[align],h6[align]')) {
    const align = block.getAttribute('align')!.toLowerCase();
    if (/^(?:left|center|right|justify)$/.test(align)) block.setAttribute('style', 'text-align:' + align + ';' + (block.getAttribute('style') ?? ''));
  }
  const { style } = document.createElement('span');
  /** Reads the background and the alignment of a part of a table and takes them out: as styles they would mark its text. */
  const take = (el: Element) => {
    const css: string[] = [];
    const align = el.getAttribute('align')?.toLowerCase();
    if (align && /^(?:left|center|right|justify)$/.test(align)) css.push('text-align:' + align);
    const color = el.getAttribute('bgcolor');
    if (color && /^#?\w+$/.test(color)) css.push('background-color:' + color);
    const tag = el.tagName.toLowerCase();
    const classes = [...el.classList].slice(0, 10).map(name => '.' + name.toLowerCase());
    for (const name of rules.size ? [tag, ...classes, ...classes.map(name => tag + name)] : []) css.push(rules.get(name) ?? '');
    css.push(el.getAttribute('style') ?? '');
    style.cssText = css.join(';');
    const found = { background: style.backgroundColor, align: style.textAlign };
    style.removeProperty('background');
    style.removeProperty('text-align');
    if (style.length) el.setAttribute('style', style.cssText);
    else el.removeAttribute('style');
    const shown = colorAllowed(found.background) && !/^(?:transparent|inherit|initial|unset|revert|rgba\(\d+, \d+, \d+, 0\))$/.test(found.background);
    return { background: shown ? found.background : null, align: /^(?:left|center|right|justify)$/.test(found.align) ? found.align : null };
  };
  for (const table of root.querySelectorAll('table')) {
    // LibreOffice formats the text of cells with this old element.
    for (const font of table.querySelectorAll('font')) {
      const css: string[] = [];
      const [color, face, size] = ['color', 'face', 'size'].map(name => font.getAttribute(name)?.trim() ?? '');
      if (/^#?\w+$/.test(color)) css.push('color:' + color);
      if (face && !/[;:(){}]/.test(face)) css.push('font-family:' + face);
      if (/^[1-7]$/.test(size)) css.push('font-size:' + FONT_SIZES[Number(size) - 1] + 'pt');
      font.setAttribute('style', [...css, font.getAttribute('style') ?? ''].join(';'));
    }
    const whole = take(table);
    for (const section of [table.tHead, ...table.tBodies, table.tFoot]) if (section) take(section);
    const rows = [...table.rows];
    rows.forEach((row, index) => {
      const line = take(row);
      let columns = 0;
      for (const cell of row.cells) {
        // The table map has a place for every covered cell.
        const across = Math.min(Math.max(1, MAX_SPAN - columns), Math.max(1, Math.trunc(Number(cell.getAttribute('colspan'))) || 1));
        columns += across;
        if (cell.hasAttribute('colspan')) cell.setAttribute('colspan', String(across));
        const widths = cell.getAttribute('data-colwidth')?.split(',');
        if (widths && !widths.every(width => /^\d{1,5}$/.test(width) && Number(width) >= 1 && Number(width) <= 10_000)) cell.removeAttribute('data-colwidth');
        if (cell.hasAttribute('rowspan')) {
          const span = cell.getAttribute('rowspan')!.trim() === '0' ? rows.length : Math.trunc(Number(cell.getAttribute('rowspan'))) || 1;
          cell.setAttribute('rowspan', String(Math.min(MAX_SPAN, rows.length - index, Math.max(1, span))));
        }
        const own = take(cell);
        const background = own.background ?? line.background ?? whole.background;
        if (background) cell.setAttribute('data-background', background);
        else cell.removeAttribute('data-background');
        const align = own.align ?? line.align;
        if (!align) continue;
        // The alignment belongs to the paragraphs of a cell.
        if (!cell.querySelector(BLOCKS)) {
          // From the inert document: under the policy, Firefox empties the style of an element of the page, and of what is moved into it.
          const paragraph = cell.ownerDocument.createElement('p');
          paragraph.append(...cell.childNodes);
          paragraph.setAttribute('style', 'text-align:' + align);
          cell.append(paragraph);
        } else for (const block of cell.querySelectorAll('p,h1,h2,h3,h4,h5,h6')) {
          const css = block.getAttribute('style') ?? '';
          if (block.closest('td,th') === cell && !/(?:^|;)\s*text-align\s*:/i.test(css)) block.setAttribute('style', 'text-align:' + align + ';' + css);
        }
      }
    });
  }
}

export function pastedMarkup(html: string): string {
  const template = document.createElement('template');
  try {
    const content = inertMarkup(html);
    prepareTables(content, cellRules(html));
    template.content.append(content);
  } catch {
    return '';
  }
  return template.innerHTML;
}

/** Excel and LibreOffice add a picture of the cells to the clipboard. The table is what the member copied. A page can use a
 *  table without text to place a picture. */
export function hasTable(html: string): boolean {
  if (!/<table[\s>]/i.test(html)) return false;
  try { return [...inertMarkup(html).querySelectorAll('table')].some(table => table.textContent?.trim()); } catch { return false; }
}

/** Whether the service stores the picture as it is: a PNG of at most 15 MiB and 16 million pixels. */
function storable(source: string): boolean {
  const [, data] = /^data:image\/png;base64,([a-z0-9+/]+=*)$/i.exec(source) ?? [];
  if (!data || data.length > 20 * 1024 * 1024 || data.length < 32 || !source.startsWith('data:image/png;base64,')) return false;
  const head = atob(data.slice(0, 32));
  if (!head.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')) return false;
  const number = (at: number) => [0, 1, 2, 3].reduce((n, i) => n * 256 + head.charCodeAt(at + i), 0);
  const [width, height] = [number(16), number(20)];
  return width >= 1 && height >= 1 && width <= 6000 && height <= 6000 && width * height <= 16_000_000;
}

/** Whether a picture in the markup must be converted before the service can store it. */
export function hasOtherPictures(html: string): boolean {
  if (!/<img[\s/]/i.test(html)) return false;
  try { return [...inertMarkup(html).querySelectorAll('img')].some(image => !storable(image.getAttribute('src')!)); } catch { return false; }
}

/** The picture as PNG, or null if it cannot be read or is too large. */
export async function storedPicture(source: string): Promise<string | null> {
  if (storable(source)) return source;
  const [, type, data] = /^data:(image\/[a-z]+);base64,([a-z0-9+/]+=*)$/i.exec(source) ?? [];
  if (!data) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = Uint8Array.from(atob(data), byte => byte.charCodeAt(0)); } catch { return null; }
  const image = await bitmap(new Blob([bytes], { type: type.toLowerCase() }));
  if (!image) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d')!.drawImage(image, 0, 0);
    const png = canvas.toDataURL('image/png');
    return storable(png) ? png : null;
  } finally { image.close(); }
}

/** The markup with every picture as the service stores it, and how many had to be left out. */
export async function convertPictures(html: string): Promise<{ html: string; left: number }> {
  // The formatting in classes must survive until the markup is pasted.
  const template = document.createElement('template');
  template.innerHTML = html;
  let left = 0;
  for (const image of template.content.querySelectorAll('img')) {
    const source = image.getAttribute('src') ?? '';
    const png = await storedPicture(source);
    if (png) image.setAttribute('src', png);
    else {
      if (source.startsWith('data:')) left++;
      image.remove();
    }
  }
  return { html: template.innerHTML, left };
}

export const leftPictures = (count: number) =>
  (count === 1 ? 'A picture was' : count + ' pictures were') + ' left out. Documents stores PNG, JPEG, WebP, GIF and AVIF within the supported size.';

/** The same for the pictures of an imported file. Those that cannot be stored are taken out. */
export async function storePictures(content: DocJSON): Promise<number> {
  let left = 0;
  const visit = async (node: DocJSON) => {
    const kept: DocJSON[] = [];
    for (const child of node.content ?? []) {
      if (child.type === 'image') {
        const png = await storedPicture(String(child.attrs?.src ?? ''));
        if (!png) { left++; continue; }
        child.attrs = { ...child.attrs, src: png };
      }
      await visit(child);
      kept.push(child);
    }
    if (node.content) node.content = kept;
  };
  await visit(content);
  return left;
}

interface DocJSON { type?: string; attrs?: Record<string, unknown>; content?: DocJSON[] }

/** Levels from a node to its deepest text or mark. */
export function levels(content: Fragment): number {
  let most = 0;
  content.forEach(node => { most = Math.max(most, 1 + Math.max(node.marks.length ? 1 : 0, levels(node.content))); });
  return most;
}
