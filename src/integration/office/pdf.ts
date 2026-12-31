import { jsPDF } from 'jspdf';
import { safeLink } from './common';
import { drawMarkers } from './pdf-lists';
import { pageDimensionsPt, type PageSetup } from '../../model/page';

const fontSizeLimit = 144;
const characterLimit = 160_000;
const refused = (reason: string) => new Error(`The PDF was not downloaded, because the document has ${reason}. Use File → Print and select Save as PDF.`);
/** Characters without a shape of their own are named by their number. */
const named = (character: string) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(character) ? `“${character}”` : 'U+' + character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

function font(style: CSSStyleDeclaration) {
  const family = style.fontFamily.toLowerCase();
  const face = /courier|mono|consolas/.test(family) ? 'courier' :
    /times|georgia|cambria|garamond/.test(family) || /(?:^|,)\s*serif$/.test(family) ? 'times' : 'helvetica';
  const bold = Number(style.fontWeight) >= 600 || style.fontWeight === 'bold';
  const italic = style.fontStyle === 'italic' || style.fontStyle === 'oblique';
  return { face, variant: bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'normal' };
}

const rgb = (value: string) => {
  const values = value.match(/[\d.]+/g)?.map(Number);
  if (!values || values.length < 3 || (values.length === 4 && values[3] !== 1)) return undefined;
  return values.slice(0, 3) as [number, number, number];
};

/** Draws selectable text at the browser's measured line and page positions. */
export async function downloadLayout(editor: HTMLElement, page: PageSetup, title: string): Promise<Blob> {
  const stack = editor.closest('.fp-stack');
  const pages = Array.from(stack?.querySelectorAll<HTMLElement>('.fp-page') ?? []);
  if (!pages.length) throw new Error('The PDF was not downloaded, because no pages are shown.');
  if (pages.length > 200) throw refused('more than 200 pages');
  if (editor.textContent.length > characterLimit) throw refused(`more than ${characterLimit.toLocaleString('en')} characters`);
  if (editor.querySelector('hr')) throw refused('a horizontal line');
  if (editor.querySelector('pre,blockquote')) throw refused('a quotation or preformatted text');
  const size = pageDimensionsPt(page);
  const orientation = size.width > size.height ? 'landscape' : 'portrait';
  const pdf = new jsPDF({ unit: 'pt', orientation, format: [size.width, size.height], compress: true });
  pdf.setProperties({ title, creator: 'FuzzyPeanut Documents' });
  const rects = pages.map(element => element.getBoundingClientRect());
  const scale = size.width / rects[0].width;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('The PDF was not downloaded, because no pages are shown.');

  function location(rect: DOMRect) {
    const middle = rect.top + rect.height / 2;
    let first = 0, last = rects.length - 1;
    while (first <= last) {
      const index = Math.floor((first + last) / 2);
      const container = rects[index];
      if (middle < container.top) last = index - 1;
      else if (middle > container.bottom) first = index + 1;
      else return { index, x: (rect.left - container.left) * scale, y: (rect.top - container.top) * scale, w: rect.width * scale, h: rect.height * scale };
    }
    throw refused('content outside its pages');
  }
  const paper = rects.map(rect => ({width:rect.width*scale,height:rect.height*scale}));
  pages.forEach((element, index) => {
    const size = paper[index];
    const orientation = size.width > size.height ? 'landscape' : 'portrait';
    if (index) pdf.addPage([size.width, size.height], orientation);
    const background = rgb(getComputedStyle(element).backgroundColor);
    if (background && background.some(component => component !== 255)) {
      pdf.setFillColor(...background);
      pdf.rect(0, 0, size.width, size.height, 'F');
    }
  });

  // Draw table cell fills and edges before text. A table row crossing a page
  // boundary must use the browser's print path until the editor can split it.
  for (const cell of editor.querySelectorAll<HTMLElement>('td,th')) {
    if (cell.parentElement?.classList.contains('fp-table-page-spacer')) continue;
    const style = getComputedStyle(cell);
    const rect = cell.getBoundingClientRect();
    const { index, x, y, w, h } = location(rect);
    if (y < -1 || y + h > paper[index].height + 1) throw refused('a table row that runs over the end of a page');
    pdf.setPage(index + 1);
    const background = rgb(style.backgroundColor);
    if (background) {
      pdf.setFillColor(...background);
      pdf.rect(x, y, w, h, 'F');
    }
    const border = rgb(style.borderTopColor);
    if (border && Number.parseFloat(style.borderTopWidth) > 0) {
      pdf.setDrawColor(...border);
      pdf.setLineWidth(Number.parseFloat(style.borderTopWidth) * .75);
      pdf.rect(x, y, w, h);
    }
  }

  for (const image of editor.querySelectorAll<HTMLImageElement | HTMLCanvasElement>('.fp-img')) {
    if (image instanceof HTMLImageElement) await image.decode();
    else if (!image.dataset.ready) throw new Error('An image is still loading or unavailable. Try again after all images are visible.');
    const w = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
    const h = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
    if (!w || !h) throw refused('a picture without a size');
    if (w * h > 16_000_000) throw refused('a picture with more than 16 million pixels');
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    if (!context) throw refused('a picture that this browser cannot draw');
    context.drawImage(image, 0, 0);
    const box = location(image.getBoundingClientRect());
    if (box.y < -1 || box.y + box.h > paper[box.index].height + 1) throw refused('a picture that runs over the end of a page');
    pdf.setPage(box.index + 1);
    pdf.addImage(canvas.toDataURL('image/png'), 'PNG', box.x, box.y, box.w, box.h);
  }

  function sizeOf(style: CSSStyleDeclaration) {
    const pt = Number.parseFloat(style.fontSize) * .75;
    if (!Number.isFinite(pt) || pt <= 0) throw refused('text without a size');
    if (pt > fontSizeLimit) throw refused(`text larger than ${fontSizeLimit} pt`);
    return pt;
  }
  drawMarkers(editor, { pdf, locate: location, setFont(style) {
    const { face, variant } = font(style), color = rgb(style.color) ?? [0, 0, 0];
    pdf.setFont(face, variant);
    pdf.setFontSize(sizeOf(style));
    pdf.setTextColor(...color);
    pdf.setFillColor(...color);
    pdf.setDrawColor(...color);
  } });

  const range = document.createRange();
  for (const root of [editor, ...pages.flatMap(element => Array.from(element.querySelectorAll('.fp-hf')))]) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      const text = current as Text;
      const parent = text.parentElement;
      // The whole text is locked in a document that is only open for reading, and always the repeated header row of a table.
      const locked = parent?.closest('[contenteditable=false]');
      if (!parent || locked && locked !== editor && !parent.closest('.fp-hf,.fp-table-continued')) continue;
      if (!text.data.trim()) continue;
      const missing = /[^\x09\x0a\x0d\x20-\x7e\xa0-\xff\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac]/u.exec(text.data);
      if (missing) throw refused(`the character ${named(missing[0])}, which the fonts of the PDF do not contain`);
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const sizePt = sizeOf(style);
      const { face, variant } = font(style);
      const textColor = rgb(style.color) ?? [0, 0, 0];
      const marked = parent.closest('.fp-highlight');
      const highlight = marked ? rgb(getComputedStyle(marked).backgroundColor) : undefined;
      const link = parent.closest<HTMLAnchorElement>('a[href]');
      const url = link && safeLink(link.getAttribute('href') ?? '');
      const decoration: string[] = [];
      for (let el: HTMLElement | null = parent; el && el !== root; el = el.parentElement) decoration.push(getComputedStyle(el).textDecorationLine);

      function draw(start: number, end: number) {
        range.setStart(text, start);
        range.setEnd(text, end);
        const boxes = Array.from(range.getClientRects()).filter(rect => rect.width > 0.01 && rect.height > 0);
        if (boxes.length > 1 && end - start > 1) {
          const middle = Math.floor((start + end) / 2);
          draw(start, middle);
          draw(middle, end);
          return;
        }
        if (!boxes.length) return;
        const { index, x, y, w, h } = location(boxes[0]);
        if (x + w > paper[index].width + 1 || x < -1 || y + h > paper[index].height + 1) throw refused('text that runs over the edge of a page');
        pdf.setPage(index + 1);
        if (highlight) {
          pdf.setFillColor(...highlight);
          pdf.rect(x, y, w, h, 'F');
        }
        pdf.setFont(face, variant);
        pdf.setFontSize(sizePt);
        pdf.setTextColor(...textColor);
        const value = text.data.slice(start, end).replace(/\u00a0/g, ' ');
        const rendered = pdf.getTextWidth(value);
        const baseline = y + h * .8;
        if (rendered > 0) pdf.text(value, x, baseline, { horizontalScale: w / rendered });
        pdf.setDrawColor(...textColor);
        pdf.setLineWidth(.5);
        if (decoration.some(line => line.includes('underline'))) pdf.line(x, baseline + 1, x + w, baseline + 1);
        if (decoration.some(line => line.includes('line-through'))) pdf.line(x, baseline - sizePt * .3, x + w, baseline - sizePt * .3);
        if (url) pdf.link(x, y, w, h, { url });
      }
      for (const match of text.data.matchAll(/[^\t\r\n]+/g)) draw(match.index, match.index + match[0].length);
    }
  }
  return pdf.output('blob');
}
