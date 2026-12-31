import type { jsPDF } from 'jspdf';

export type PageBox = { index: number; x: number; y: number; w: number; h: number };
type Drawing = { pdf: jsPDF; locate: (rect: DOMRect) => PageBox; setFont: (style: CSSStyleDeclaration) => void };

const ROMAN: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

/** The number of a list item as the browser shows it. Letters and Roman numerals have limits, and then it shows digits. */
export function ordinal(type: string, value: number) {
  let shown = '';
  if (type.endsWith('-alpha')) {
    for (let rest = value; rest > 0; rest = Math.floor((rest - 1) / 26)) shown = String.fromCharCode(97 + (rest - 1) % 26) + shown;
  } else if (type.endsWith('-roman') && value < 4000) {
    let rest = value;
    for (const [size, letters] of ROMAN) for (; rest >= size; rest -= size) shown += letters;
  }
  return !shown ? String(value) : type.startsWith('upper') ? shown.toUpperCase() : shown;
}

/** The box of the first line of an item, and how far its baseline is from the top. The text is drawn with the same share. */
function firstLine(item: HTMLElement) {
  const paragraph = item.firstElementChild ?? item;
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!(text as Text).length || text.parentElement!.closest('[contenteditable=false]')?.closest('li')) continue;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const rect = Array.from(range.getClientRects()).find(rect => rect.height > 0);
    if (rect) return { rect, share: .8 };
  }
  const image = paragraph.querySelector('.fp-img');
  if (image) return { rect: image.getBoundingClientRect(), share: 1 };
  return { rect: paragraph.getBoundingClientRect(), share: .75 };
}

/**
 * Draws the markers of lists, which the browser does not have as text. The standard fonts of a PDF have no star, arrow, tick
 * or hollow bullet, so these are shapes.
 */
export function drawMarkers(editor: HTMLElement, { pdf, locate, setFont }: Drawing) {
  for (const item of editor.querySelectorAll<HTMLElement>('li')) {
    const list = item.parentElement as HTMLElement, style = getComputedStyle(item);
    const { rect, share } = firstLine(item);
    const box = locate(new DOMRect(item.getBoundingClientRect().left, rect.top, 1, rect.height));
    const right = box.x, baseline = box.y + box.h * share;
    pdf.setPage(box.index + 1);
    if (list.dataset.style === 'check') {
      drawCheckbox(pdf, right - 20, baseline - 9.5, item.dataset.checked === 'true');
      continue;
    }
    setFont(style);
    const size = pdf.getFontSize(), space = pdf.getTextWidth(' '), type = style.listStyleType;
    // Halfway up the small letters.
    const middle = baseline - size * .27;
    if (list instanceof HTMLOListElement) {
      // The space between two pages is in the list too, where a page begins with a later item.
      const items = Array.from(list.children).filter(child => child.tagName === 'LI');
      const label = ordinal(type, list.start + items.indexOf(item)) + '.';
      pdf.text(label, right - space - pdf.getTextWidth(label), baseline);
    } else if (type === 'disc' || type === 'circle') {
      pdf.setLineWidth(size * .06);
      pdf.circle(right - size * .95, middle, size * (type === 'disc' ? .17 : .15), type === 'disc' ? 'F' : 'S');
    } else if (type === 'square') {
      pdf.rect(right - size * 1.1, middle - size * .15, size * .3, size * .3, 'F');
    } else if (type.includes('–')) {
      pdf.text('–', right - space * 2 - pdf.getTextWidth('–'), baseline);
    } else if (type.includes('★')) {
      const radius = size * .42, x = right - space * 2 - radius, y = baseline - size * .34;
      shape(pdf, Array.from({ length: 10 }, (_, corner) => {
        const angle = corner * Math.PI / 5, length = corner % 2 ? radius * .4 : radius;
        return [x + Math.sin(angle) * length, y - Math.cos(angle) * length];
      }));
    } else {
      const width = size * .75, x = right - space * 2 - width, y = baseline - size * .34;
      shape(pdf, [[x, y - size * .27], [x + width, y], [x, y + size * .27], [x + width * .28, y]]);
    }
  }
}

function shape(pdf: jsPDF, points: number[][]) {
  pdf.lines(points.slice(1).map(([x, y], index) => [x - points[index][0], y - points[index][1]]), points[0][0], points[0][1], [1, 1], 'F', true);
}

/** The box and the tick of the editor, in the colors of its style sheet. */
function drawCheckbox(pdf: jsPDF, x: number, y: number, checked: boolean) {
  const color: [number, number, number] = checked ? [26, 115, 232] : [95, 99, 104];
  pdf.setDrawColor(...color);
  if (checked) pdf.setFillColor(...color);
  else pdf.setFillColor(255, 255, 255);
  pdf.setLineWidth(1.1);
  pdf.roundedRect(x + .55, y + .55, 9.9, 9.9, 1, 1, 'FD');
  if (!checked) return;
  pdf.setDrawColor(255, 255, 255);
  pdf.setLineWidth(1.2);
  pdf.lines([[2.2, 2.3], [4.2, -4.8]], x + 2.5, y + 5.7);
}
