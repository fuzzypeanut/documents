import { CONTENT_NODE, MAX_CONTENTS, insertedContent } from './content';
import { PARAGRAPH_PROPERTIES } from './formatting';
import { PAPER_SIZES, validateMargins, type PageSetup } from './page';

export const MAX_IMPORT_BYTES = 24 * 1024 * 1024;

export function imageSourceAllowed(source: unknown): source is string {
  if (typeof source !== 'string' || source.length > 21 * 1024 * 1024) return false;
  const base64 = /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml);base64,/i.exec(source);
  // Without the i flag the long part is checked much faster.
  return base64 ? /^[A-Za-z0-9+/]+=*$/.test(source.slice(base64[0].length)) : /^data:image\/svg\+xml;utf8,[a-z0-9%!'()*._~-]+$/i.test(source);
}

export function colorAllowed(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|[a-z]+|rgba?\([\d.,% /]+\)|hsla?\([\d.,% /]+\))$/i.test(value);
}

/**
 * The color as #rrggbb, which the exports need. Null for one that has no such form, is transparent, or repeats what is
 * around it. The browser gives styles as rgb().
 */
export function plainColor(value: string | null | undefined): string | null {
  const color = value?.trim().toLowerCase() ?? '';
  if (/^#[\da-f]{6}$/.test(color)) return color;
  const [red, green, blue, alpha = 1] = /^rgba?\(([\d., ]+)\)$/.exec(color)?.[1].split(',').map(Number) ?? [];
  // On white paper.
  if (blue !== undefined) return alpha > 0 ? '#' + [red, green, blue].map(part => Math.round(255 + (part - 255) * alpha).toString(16).padStart(2, '0')).join('') : null;
  if (!colorAllowed(color) || color === 'currentcolor') return null;
  const canvas = document.createElement('canvas').getContext('2d');
  if (!canvas) return null;
  // A canvas ignores what is not a color, and keeps the one before.
  const [one, two] = ['#000000', '#ffffff'].map(before => {
    canvas.fillStyle = before;
    canvas.fillStyle = color;
    return String(canvas.fillStyle);
  });
  return one !== two ? null : one.startsWith('#') ? one : plainColor(one);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid document object.');
  return value as Record<string, unknown>;
}

function fields(value: unknown, allowed: string[]) {
  const result = record(value);
  if (Object.keys(result).some(key => !allowed.includes(key))) throw new Error('Unknown document field.');
  return result;
}

export function validatePage(page: PageSetup) {
  fields(page, ['size', 'orientation', 'margins', 'color']);
  fields(page.margins, ['left', 'right', 'top', 'bottom']);
  if (!Object.hasOwn(PAPER_SIZES, page.size) || !['portrait', 'landscape'].includes(page.orientation) ||
    !colorAllowed(page.color) || validateMargins(page)) throw new Error('Invalid page setup.');
}

/** Check the properties a rejected formatting change would restore. */
function validatePrior(type: string, value: unknown) {
  const prior = record(value);
  const keys = type === 'paragraph' ? [...PARAGRAPH_PROPERTIES] : type === 'table_cell' || type === 'table_header' ? ['background'] :
    type === 'doc' || type === 'page_break' ? ['page'] : [];
  if (!keys.length || keys.some(key => !(key in prior))) throw new Error('Invalid previous formatting.');
  fields(prior, type === 'paragraph' ? [...keys, 'list', 'text'] : keys);
  if ('page' in prior) return validatePage(prior.page as PageSetup);
  const { list, text: _text, ...attrs } = prior;
  if (type === 'paragraph') {
    if (!['normal','title','subtitle','h1','h2','h3','h4','h5','h6'].includes(String(attrs.style)) ||
        ![null,'left','right','center','justify'].includes(attrs.align as string | null)) throw new Error('Invalid previous formatting.');
    for (const key of PARAGRAPH_PROPERTIES.slice(2)) {
      const number = attrs[key];
      if (number !== null && (typeof number !== 'number' || !Number.isFinite(number) || Math.abs(number) > 2000)) throw new Error('Invalid previous formatting.');
    }
    if (list != null) {
      const { type: kind, listStyle, order } = fields(list, ['type', 'listStyle', 'order']);
      if (!['bullet_list','ordered_list'].includes(String(kind)) || typeof listStyle !== 'string' || !/^[a-z\d-]{1,32}$/i.test(listStyle) ||
          !Number.isInteger(order) || Number(order) < 0 || Number(order) > 100_000) throw new Error('Invalid previous list.');
    }
  } else if (attrs.background !== null && !colorAllowed(attrs.background)) throw new Error('Invalid previous formatting.');
}

export function validateTree(value: unknown, mostContents = MAX_CONTENTS): void {
  let count = 0;
  let bytes = 0;
  let contents = 0;
  function visit(item: unknown, depth: number, marks = false) {
    if (++count > 100_000 || depth > 48) throw new Error('Document is too complex.');
    const node = fields(item, marks ? ['type', 'attrs'] : ['type', 'attrs', 'text', 'content', 'marks']);
    if (typeof node.type !== 'string' || node.type.length > 40) throw new Error('Invalid document node.');
    if (node.text !== undefined) {
      if (typeof node.text !== 'string' || (bytes += node.text.length) > MAX_IMPORT_BYTES) throw new Error('Invalid document text.');
    }
    if (node.type === CONTENT_NODE) {
      const element = insertedContent(node.attrs);
      if (!element || ++contents > mostContents) throw new Error('Invalid content of another application.');
      if ((bytes += JSON.stringify(element).length) > MAX_IMPORT_BYTES) throw new Error('Document is too large.');
    } else if (node.attrs !== undefined) {
      for (const [key, attr] of Object.entries(record(node.attrs))) {
        if (node.type === 'page_break' && key === 'section') {
          if (attr !== null) validatePage(attr as PageSetup);
          continue;
        }
        if (key === 'formatChange') {
          if (attr === null) continue;
          const { before, ...identity } = record(attr);
          if (identity.kind !== 'formatting' || !identity.id || !identity.actor || identity.time === undefined ||
              (node.type === 'page_break' && !(node.attrs as Record<string, unknown>).section)) throw new Error('Invalid formatting revision.');
          visit({ type: 'reviewChange', attrs: identity }, depth + 1, true);
          if (before != null) {
            validatePrior(String(node.type), before);
            const { text } = record(before);
            if (text !== undefined) {
              const styles = fields(text, ['before', 'after']);
              for (const side of ['before', 'after']) {
                if (!Array.isArray(styles[side])) throw new Error('Invalid previous formatting.');
                visit({ type: 'reviewChange', attrs: { before: styles[side] } }, depth + 1, true);
              }
            }
          }
          continue;
        }
        if (key === 'page' || key === 'headerFooter') {
          if (node.type !== 'doc') throw new Error('Unexpected page metadata.');
          fields(attr, key === 'page' ? ['size', 'orientation', 'margins', 'color'] :
            ['header','footer','firstHeader','firstFooter','differentFirstPage','startNumber','headerMargin','footerMargin']);
          if (key === 'page' && record(attr).margins !== undefined) fields(record(attr).margins, ['top','left','bottom','right']);
          if (key === 'headerFooter') {
            for (const [field, entry] of Object.entries(record(attr))) {
              if (['header','footer','firstHeader','firstFooter'].includes(field)) {
                if (Object.values(fields(entry, ['left','center','right'])).some(text => typeof text !== 'string' || text.length > 1000))
                  throw new Error('Invalid header or footer text.');
              } else if (field === 'differentFirstPage' ? typeof entry !== 'boolean' :
                typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0 || entry > 100_000) {
                throw new Error('Invalid header or footer setting.');
              }
            }
          }
          continue;
        }
        if (key === 'src') {
          if (node.type !== 'image' || !imageSourceAllowed(attr) || (bytes += attr.length) > MAX_IMPORT_BYTES) throw new Error('Unsupported image source.');
          continue;
        }
        if (((node.type==='paragraph' && key==='breakChange') || (node.type==='table_row' && key==='rowChange')) && attr!==null) {
          const value=record(attr);
          if (!['insertion','deletion'].includes(String(value.kind)) || !value.id || !value.actor || value.time===undefined || value.before!=null)
            throw new Error('Invalid structural revision.');
          visit({type:'reviewChange',attrs:value},depth+1,true);
          continue;
        }
        if (marks && node.type === 'reviewChange') {
          if (key==='before') {
            if (attr===null) continue;
            if (!Array.isArray(attr) || attr.length>10) throw new Error('Invalid formatting revision.');
            for(const prior of attr) {
              const type=record(prior).type;
              if (typeof type!=='string'||!['bold','italic','underline','strike','fontFamily','fontSize','color','highlight','superscript','subscript'].includes(type))
                throw new Error('Unsupported previous text format.');
              visit(prior,depth+1,true);
            }
            continue;
          }
          const validated = key === 'id' ? typeof attr === 'string' && /^s[a-f0-9]{16}$/.test(attr) :
            key === 'actor' ? typeof attr === 'string' && /^[a-z0-9._-]{1,64}$/i.test(attr) :
            key === 'time' ? typeof attr === 'number' && Number.isSafeInteger(attr) && attr >= 0 && attr <= 253_402_300_799_999 :
            key === 'kind' ? attr === 'insertion' || attr === 'deletion' || attr === 'formatting' :
            key === 'source' && (attr === null || typeof attr === 'string' && new TextEncoder().encode(attr).length <= 256);
          if (!validated) throw new Error('Invalid tracked change.');
          continue;
        }
        if (attr === null) continue;
        const valid = key === 'colwidth'
          ? Array.isArray(attr) && attr.length <= 100 && attr.every(n => Number.isFinite(n) && n > 0 && n <= 10_000)
          : typeof attr === 'number' ? Number.isFinite(attr) && Math.abs(attr) <= 10_000
          : typeof attr === 'string' ? attr.length <= 2048
          : typeof attr === 'boolean';
        if (!valid || (['color','background'].includes(key) && !colorAllowed(attr))) throw new Error('Invalid document attributes.');
      }
    }
    for (const field of ['marks','content'] as const) {
      if (node[field] === undefined) continue;
      const children = node[field];
      if (!Array.isArray(children) || children.length > 100_000) throw new Error('Invalid document structure.');
      if (node.type==='table' && children.some(row=>row?.attrs?.rowChange) &&
          children.some(row=>row?.content?.some((cell:any)=>(cell?.attrs?.rowspan??1)!==1)))
        throw new Error('Tracked table rows cannot have vertical merges.');
      if (['bullet_list','ordered_list'].includes(String(node.type)) && children.at(-1)?.content?.at(-1)?.attrs?.breakChange)
        throw new Error('A tracked paragraph break needs a following paragraph.');
      children.forEach((child,index)=>{
        visit(child,depth+1,field==='marks');
        const joinsNextItem = node.type==='list_item' && index===children.length-1;
        if (child.attrs?.breakChange && !joinsNextItem && children[index+1]?.type!=='paragraph')
          throw new Error('A tracked paragraph break needs a following paragraph.');
      });
    }
  }
  visit(value, 0);
}

export function inertMarkup(html: string): DocumentFragment {
  if (html.length > MAX_IMPORT_BYTES) throw new Error('Imported content is too large.');
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll('script,style,iframe,object,embed,link,base,meta,svg,math,picture,video,audio,source,form')) element.remove();
  for (const image of template.content.querySelectorAll('img')) {
    image.removeAttribute('srcset');
    if (!imageSourceAllowed(image.getAttribute('src'))) image.remove();
  }
  return template.content;
}
