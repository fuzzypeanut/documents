import { colorAllowed, imageSourceAllowed, linkAddress } from './input';
/**
 * The document schema. Pure data: no DOM access beyond toDOM/parseDOM specs, so it runs in Node tests.
 */
import { Schema, type NodeSpec, type MarkSpec, type Attrs, type DOMOutputSpec } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';
import { CONTENT_NODE, contentAttrs, contentRule, contentSpec, tableText, type InsertedContent } from './content';
import { DEFAULT_HEADER_FOOTER, DEFAULT_PAGE } from './page';
import { FONTS, fontStack, styleDef, type ParagraphStyleId } from './styles';
import { pxToPt, round } from './units';

export type Align = 'left' | 'center' | 'right' | 'justify';
export type ImageWrap = 'inline' | 'left' | 'right' | 'block';

/** Paragraph-level attributes shared by every text block. Lengths in pt; null = style default. */
export interface ParagraphAttrs {
  style: ParagraphStyleId;
  align: Align | null;
  indent: number;
  firstIndent: number;
  rightIndent: number;
  lineHeight: number | null;
  spaceBefore: number | null;
  spaceAfter: number | null;
}

/** Script-capable URL schemes are never stored or rendered as links. */
export const UNSAFE_URL = /^\s*(javascript|vbscript|data):/i;

const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

/** In pt. Null for a length that a stored document may not have. */
function parseLength(value: string | null | undefined): number | null {
  const m = /^(-?[\d.]+)\s*(pt|px|in|cm|mm|em)?$/.exec(value?.trim() ?? '');
  if (!m) return null;
  const n = parseFloat(m[1]);
  const pt = round({ px: pxToPt(n), in: n * 72, cm: (n * 72) / 2.54, mm: (n * 72) / 25.4, em: n * 11 }[m[2] ?? ''] ?? n);
  return Math.abs(pt) <= 2000 ? pt : null;
}

function parseParagraphAttrs(dom: HTMLElement, style: ParagraphStyleId): ParagraphAttrs {
  const s = dom.style;
  const align = s.textAlign as Align;
  const lh = parseFloat(s.lineHeight);
  return {
    style,
    align: ['left', 'center', 'right', 'justify'].includes(align) ? align : null,
    indent: parseLength(s.marginLeft) ?? 0,
    firstIndent: parseLength(s.textIndent) ?? 0,
    rightIndent: parseLength(s.marginRight) ?? 0,
    lineHeight: lh >= 0.5 && lh <= 10 && !/px|pt|%/.test(s.lineHeight) ? lh : null,
    spaceBefore: parseLength(s.paddingTop),
    spaceAfter: parseLength(s.paddingBottom),
  };
}

/** At most 2048 bytes, as the service stores it. */
function shortText(value: string | null): string | null {
  if (value === null) return null;
  const short = value.replace(/\0/g, '').slice(0, 682);
  // The cut may have left the first half of a character.
  const last = short.charCodeAt(short.length - 1);
  return last >= 0xd800 && last < 0xdc00 ? short.slice(0, -1) : short;
}

function storedListStyle(dom: HTMLElement): string | null {
  return /^[a-z\d-]{1,32}$/i.exec(dom.getAttribute('data-style') ?? '')?.[0] ?? null;
}

export function paragraphCss(attrs: Attrs): string {
  const css: string[] = [];
  if (attrs.align) css.push(`text-align:${attrs.align}`);
  if (attrs.indent) css.push(`margin-left:${attrs.indent}pt`);
  if (attrs.firstIndent) css.push(`text-indent:${attrs.firstIndent}pt`);
  if (attrs.rightIndent) css.push(`margin-right:${attrs.rightIndent}pt`);
  if (attrs.lineHeight) css.push(`line-height:${attrs.lineHeight}`);
  if (attrs.spaceBefore != null) css.push(`padding-top:${attrs.spaceBefore}pt`);
  if (attrs.spaceAfter != null) css.push(`padding-bottom:${attrs.spaceAfter}pt`);
  return css.join(';');
}

const paragraphAttrSpec = {
  formatChange: { default: null },
  breakChange: { default: null },
  style: { default: 'normal' },
  align: { default: null },
  indent: { default: 0 },
  firstIndent: { default: 0 },
  rightIndent: { default: 0 },
  lineHeight: { default: null },
  spaceBefore: { default: null },
  spaceAfter: { default: null },
};

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: 'block+',
    attrs: {
      page: { default: DEFAULT_PAGE },
      headerFooter: { default: DEFAULT_HEADER_FOOTER },
      formatChange: { default: null },
    },
  },

  /** Every text block (normal text, title, subtitle, headings) is a paragraph with a named style. */
  paragraph: {
    content: 'inline*',
    group: 'block',
    attrs: paragraphAttrSpec,
    parseDOM: [
      ...HEADING_TAGS.map((tag) => ({
        tag,
        getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, tag as ParagraphStyleId),
      })),
      { tag: 'p.fp-title', priority: 60, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'title') },
      { tag: 'p.title', priority: 55, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'title') },
      { tag: 'p.fp-subtitle', priority: 60, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'subtitle') },
      { tag: 'p.subtitle', priority: 55, getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'subtitle') },
      { tag: 'p', getAttrs: (dom: HTMLElement) => parseParagraphAttrs(dom, 'normal') },
    ],
    toDOM(node): DOMOutputSpec {
      const def = styleDef(node.attrs.style);
      const attrs: Record<string, string> = {};
      const css = paragraphCss(node.attrs);
      if (css) attrs.style = css;
      if (node.attrs.formatChange) attrs['data-format-change'] = 'paragraph';
      if (node.attrs.breakChange) attrs['data-break-change'] = node.attrs.breakChange.kind;
      if (node.attrs.style === 'title' || node.attrs.style === 'subtitle') attrs.class = `fp-${node.attrs.style}`;
      return [def.tag, attrs, 0];
    },
  },

  text: { group: 'inline' },

  hard_break: {
    inline: true,
    group: 'inline',
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM: () => ['br'],
  },

  image: {
    inline: true,
    group: 'inline',
    draggable: true,
    atom: true,
    attrs: {
      src: { validate: 'string' },
      alt: { default: '' },
      title: { default: null },
      width: { default: null },
      height: { default: null },
      wrap: { default: 'inline' },
    },
    parseDOM: [
      {
        tag: 'img[src]',
        getAttrs(dom: HTMLElement) {
          const img = dom as HTMLImageElement;
          if (!imageSourceAllowed(img.getAttribute('src'))) return false;
          const size = (value: string, attribute: string) => {
            const n = parseFloat(value) || parseFloat(img.getAttribute(attribute) || '');
            return n >= 1 && n <= 10_000 ? n : null;
          };
          const w = size(img.style.width, 'width');
          const h = size(img.style.height, 'height');
          const wrap = /^(?:inline|left|right|block)$/.exec(img.getAttribute('data-wrap') ?? '')?.[0] ?? (img.style.float === 'left' ? 'left' : img.style.float === 'right' ? 'right' : 'inline');
          return { src: img.getAttribute('src'), alt: shortText(img.getAttribute('alt')) ?? '', title: shortText(img.getAttribute('title')), width: w, height: h, wrap };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const { src, alt, title, width, height, wrap } = node.attrs;
      const css: string[] = [];
      if (width) css.push(`width:${width}px`);
      if (height) css.push(`height:${height}px`);
      if (wrap === 'left') css.push('float:left;margin:0 12px 6px 0');
      if (wrap === 'right') css.push('float:right;margin:0 0 6px 12px');
      if (wrap === 'block') css.push('display:block;margin:6px auto');
      return ['img', { src: imageSourceAllowed(src) ? src : null, alt, title, 'data-wrap': wrap, class: `fp-img fp-img-${wrap}`, style: css.join(';') }];
    },
  },

  horizontal_rule: {
    group: 'block',
    parseDOM: [{ tag: 'hr' }],
    toDOM: () => ['div', { class: 'fp-hr' }, ['hr']],
  },

  page_break: {
    attrs: { section: { default: null }, formatChange: { default: null } },
    group: 'block',
    atom: true,
    selectable: true,
    parseDOM: [{ tag: 'div[data-page-break]' }, { tag: 'div.fp-page-break' }],
    toDOM: node => ['div', { class: 'fp-page-break', 'data-page-break': 'true',
      'data-section': node.attrs.section ? 'true' : null,
      'data-format-change': node.attrs.formatChange ? 'section' : null, title: node.attrs.section ? 'Section break' : 'Page break' }],
  },

  /** A table or picture of another application. Closed: only its attributes change. */
  [CONTENT_NODE]: {
    group: 'block',
    atom: true,
    draggable: true,
    attrs: contentAttrs,
    leafText: (node) => {
      const { table, alt } = node.attrs as InsertedContent;
      return table ? tableText(table) : alt;
    },
    parseDOM: [contentRule],
    toDOM: contentSpec,
  },

  bullet_list: {
    group: 'block',
    content: 'list_item+',
    attrs: { listStyle: { default: 'disc' } },
    parseDOM: [
      {
        tag: 'ul',
        getAttrs: (dom: HTMLElement) => ({
          listStyle: storedListStyle(dom) ?? (dom.getAttribute('data-type') === 'checklist' ? 'check' : 'disc'),
        }),
      },
    ],
    toDOM: (node) => ['ul', { 'data-style': node.attrs.listStyle }, 0],
  },

  ordered_list: {
    group: 'block',
    content: 'list_item+',
    attrs: { order: { default: 1 }, listStyle: { default: 'decimal' } },
    parseDOM: [
      {
        tag: 'ol',
        getAttrs: (dom: HTMLElement) => ({
          order: /^\d{1,5}$/.test(dom.getAttribute('start') ?? '') ? Number(dom.getAttribute('start')) : 1,
          listStyle: storedListStyle(dom) ?? 'decimal',
        }),
      },
    ],
    toDOM: (node) => {
      const attrs: Record<string, string> = { 'data-style': node.attrs.listStyle };
      if (node.attrs.order !== 1) attrs.start = String(node.attrs.order);
      return ['ol', attrs, 0];
    },
  },

  list_item: {
    content: 'paragraph block*',
    defining: true,
    attrs: { checked: { default: false } },
    parseDOM: [{ tag: 'li', getAttrs: (dom: HTMLElement) => ({ checked: dom.getAttribute('data-checked') === 'true' }) }],
    toDOM: (node) => ['li', node.attrs.checked ? { 'data-checked': 'true' } : {}, 0],
  },

  ...tableNodes({
    tableGroup: 'block',
    cellContent: 'block+',
    cellAttributes: {
      formatChange: {
        default: null,
        setDOMAttr(value, attrs) {
          if (value) attrs['data-format-change'] = 'cell';
        },
      },
      background: {
        default: null,
        getFromDOM: (dom) => {
          const value = dom.getAttribute('data-background') || (dom as HTMLElement).style.backgroundColor;
          return colorAllowed(value) ? value : null;
        },
        setDOMAttr(value, attrs) {
          if (value) attrs.style = ((attrs.style as string) || '') + `background-color:${value};`;
        },
      },
    },
  }),
};

nodes.table_row = {
  ...nodes.table_row,
  attrs:{rowChange:{default:null}},
  toDOM:node=>['tr',node.attrs.rowChange ? {class:'fp-review-row-'+node.attrs.rowChange.kind} : {},0],
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: { href: { validate: 'string' }, title: { default: null } },
    inclusive: false,
    parseDOM: [
      {
        tag: 'a[href]',
        getAttrs: (dom: HTMLElement) => {
          const href = linkAddress(dom.getAttribute('href'));
          return href ? { href, title: shortText(dom.getAttribute('title')) } : false;
        },
      },
    ],
    toDOM: (mark) => ['a', { href: UNSAFE_URL.test(mark.attrs.href) ? '#' : mark.attrs.href, title: mark.attrs.title, rel: 'noopener noreferrer nofollow' }, 0],
  },
  bold: {
    parseDOM: [
      { tag: 'strong' },
      { tag: 'b', getAttrs: (node: HTMLElement) => node.style.fontWeight !== 'normal' && null },
      { style: 'font-weight=400', clearMark: (m) => m.type.name === 'bold' },
      { style: 'font-weight', getAttrs: (value: string) => /^(bold(er)?|[6-9]\d{2,})$/.test(value) && null },
    ],
    toDOM: () => ['strong', 0],
  },
  italic: {
    parseDOM: [
      { tag: 'i' },
      { tag: 'em' },
      { style: 'font-style=italic' },
      { style: 'font-style=normal', clearMark: (m) => m.type.name === 'italic' },
    ],
    toDOM: () => ['em', 0],
  },
  underline: {
    parseDOM: [{ tag: 'u' }, { style: 'text-decoration', consuming: false, getAttrs: (v: string) => v.includes('underline') && null }],
    toDOM: () => ['u', 0],
  },
  strike: {
    parseDOM: [
      { tag: 's' },
      { tag: 'del' },
      { tag: 'strike' },
      { style: 'text-decoration', getAttrs: (v: string) => v.includes('line-through') && null },
    ],
    toDOM: () => ['s', 0],
  },
  superscript: {
    excludes: 'subscript',
    parseDOM: [{ tag: 'sup' }, { style: 'vertical-align=super' }],
    toDOM: () => ['sup', 0],
  },
  subscript: {
    excludes: 'superscript',
    parseDOM: [{ tag: 'sub' }, { style: 'vertical-align=sub' }],
    toDOM: () => ['sub', 0],
  },
  fontFamily: {
    attrs: { family: { validate: 'string' } },
    parseDOM: [
      {
        style: 'font-family',
        getAttrs(value: string) {
          const first = value.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
          // The service stores no other names.
          if (!/^[\p{L}\p{N} ._-]+$/u.test(first) || new TextEncoder().encode(first).length > 128) return false;
          const known = FONTS.find((f) => f.name.toLowerCase() === first.toLowerCase());
          return { family: known ? known.name : first };
        },
      },
    ],
    toDOM: (mark) => ['span', { style: `font-family:${fontFamilyCss(mark.attrs.family)}`, 'data-font': mark.attrs.family }, 0],
  },
  fontSize: {
    attrs: { size: { validate: 'number' } },
    parseDOM: [
      {
        style: 'font-size',
        getAttrs(value: string) {
          const pt = parseLength(value);
          return pt && pt >= 1 && pt <= 400 ? { size: pt } : false;
        },
      },
    ],
    toDOM: (mark) => ['span', { style: `font-size:${mark.attrs.size}pt` }, 0],
  },
  color: {
    attrs: { color: { validate: 'string' } },
    parseDOM: [{ style: 'color', getAttrs: (value: string) => (colorAllowed(value) ? { color: value } : false) }],
    toDOM: (mark) => ['span', { style: `color:${mark.attrs.color}` }, 0],
  },
  highlight: {
    attrs: { color: { validate: 'string' } },
    parseDOM: [
      { tag: 'mark', getAttrs: (dom: HTMLElement) => ({ color: colorAllowed(dom.style.backgroundColor) ? dom.style.backgroundColor : '#fff475' }) },
      {
        style: 'background-color',
        getAttrs: (value: string) => (colorAllowed(value) && !/transparent|rgba\(0, 0, 0, 0\)|^inherit|^initial/.test(value) ? { color: value } : false),
      },
    ],
    toDOM: (mark) => ['span', { style: `background-color:${mark.attrs.color}`, class: 'fp-highlight' }, 0],
  },
  reviewChange: {
    attrs: {
      id: { validate: 'string' }, actor: { validate: 'string' },
      time: { validate: 'number' }, kind: { validate: 'string' },
      source: { default: null, validate: 'string|null' },
      before: { default: null },
    },
    inclusive: false,
    toDOM: mark => ['span', {
      class: mark.attrs.kind === 'formatting' ? 'fp-review-formatting' : mark.attrs.kind === 'deletion' ? 'fp-review-deletion' : 'fp-review-insertion',
      'data-review-change': mark.attrs.id,
    }, 0],
  },
  /** Anchors a comment thread. Several comments may overlap, so instances of this mark don't exclude each other. */
  comment: {
    attrs: { id: { validate: 'string' } },
    inclusive: false,
    excludes: '',
    parseDOM: [{ tag: 'span[data-comment-id]', getAttrs: (dom: HTMLElement) => ({ id: dom.getAttribute('data-comment-id') }) }],
    toDOM: (mark) => ['span', { 'data-comment-id': mark.attrs.id, class: 'fp-comment-anchor' }, 0],
  },
};

function fontFamilyCss(name: string): string {
  return fontStack(name).replace(/"/g, "'");
}

export const schema = new Schema({ nodes, marks });

export type NodeName = keyof typeof nodes;
