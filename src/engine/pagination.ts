/**
 * Visual pagination.
 *
 * The document is edited as one continuous ProseMirror view whose width equals the page's text width.
 * After each change we measure the natural layout and insert invisible spacer widgets wherever content
 * would cross a page's bottom margin, pushing it to the top of the next page. Paragraphs are split
 * between lines or rows of long tables. Rules and images move as a whole. Page backgrounds, headers and footers are
 * drawn behind the text by the UI from the resulting page count.
 *
 * Coordinates: editor y = 0 is the top of page 1's text area. Page i's text area spans
 * [i * pitch, i * pitch + contentHeight), where pitch = pageHeight + gap.
 */
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { CONTENT_NODE } from '../model/content';
import { pageGeometry, type PageGeometry, type PageSetup } from '../model/page';

export interface PaginationState {
  decorations: DecorationSet;
  pageCount: number;
  /** Document position at which each page starts (page 0 starts at 0). */
  pageStarts: number[];
  geometry?: PageGeometry[];
}

export const paginationKey = new PluginKey<PaginationState>('pagination');

export interface PaginationOptions {
  /** Vertical gap between pages in CSS px. Set to 0 while printing. */
  gap: number;
  /** Called whenever the layout changes. */
  onLayout?: (s: PaginationState) => void;
}

type UnitKind = 'text' | 'block' | 'table' | 'row' | 'break';
interface Unit {
  pos: number;
  node: PMNode;
  kind: UnitKind;
  columns?: number;
  lastRow?: number;
  /** A row in the table of a closed element, which has no position of its own. The first one stands for the start of the element. */
  row?: HTMLTableRowElement;
  dom?: HTMLElement;
  end?: HTMLElement;
}

/** A page gap inside the table of a closed element. Decorations cannot go there. */
interface RowGap { row: HTMLTableRowElement; height: number; columns: number; headers: HTMLElement[] }

const CONTAINERS = new Set(['bullet_list', 'ordered_list', 'list_item']);

/** Flattens the document into the blocks that pagination places. */
export function layoutUnits(doc: PMNode): Unit[] {
  const units: Unit[] = [];
  const walk = (node: PMNode, base: number) => {
    node.forEach((child, offset) => {
      const pos = base + offset;
      const name = child.type.name;
      if (name === 'page_break') units.push({ pos, node: child, kind: 'break' });
      else if (child.isTextblock) units.push({ pos, node: child, kind: 'text' });
      else if (name === 'table') units.push({ pos, node: child, kind: 'table' });
      else if (CONTAINERS.has(name)) walk(child, pos + 1);
      else units.push({ pos, node: child, kind: 'block' });
    });
  };
  walk(doc, 0);
  return units;
}

/** Where a spacer for a unit goes: before the outermost list/item that the unit begins. */
export function spacerAnchor(doc: PMNode, pos: number): number {
  let $p = doc.resolve(pos);
  let anchor = pos;
  for (let d = $p.depth; d > 0; d--) {
    if (!CONTAINERS.has($p.node(d).type.name) || $p.index(d) !== 0) break;
    anchor = $p.before(d);
    $p = doc.resolve(anchor);
    d = $p.depth + 1;
  }
  return anchor;
}

function blockSpacer(height: number): HTMLElement {
  const el = document.createElement('div');
  el.className = 'fp-page-spacer';
  el.contentEditable = 'false';
  el.style.height = `${height}px`;
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function inlineSpacer(height: number): HTMLElement {
  const el = document.createElement('span');
  el.className = 'fp-page-spacer fp-page-spacer-inline';
  el.contentEditable = 'false';
  el.style.display = 'block';
  el.style.height = `${height}px`;
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function rowSpacer(height: number, columns: number): HTMLElement {
  const row = document.createElement('tr');
  row.className = 'fp-table-page-spacer';
  row.contentEditable = 'false';
  row.setAttribute('aria-hidden', 'true');
  const cell = row.insertCell();
  cell.colSpan = columns;
  cell.style.height = height + 'px';
  return row;
}

/** A copy of a header row on the next page. */
function continuedRow(header: HTMLElement): HTMLElement {
  const copy = header.cloneNode(true) as HTMLElement;
  copy.classList.add('fp-table-continued');
  copy.setAttribute('aria-hidden','true');
  copy.contentEditable = 'false';
  copy.inert = true;
  copy.querySelectorAll('[id]').forEach(el=>el.removeAttribute('id'));
  return copy;
}

function removeRowGaps(root: HTMLElement) {
  for (const row of root.querySelectorAll('.fp-content-table .fp-table-page-spacer, .fp-content-table .fp-table-continued')) row.remove();
}

/** The groups of rows of a long table in a closed element that can start a page. */
function contentRows(unit: Unit, view: EditorView, contentHeight: number, scale: number, repeatAt: Map<number | HTMLElement, { headers: HTMLElement[]; height: number }>): Unit[] {
  const dom = view.nodeDOM(unit.pos) as HTMLElement | null;
  const body = dom?.querySelector<HTMLTableElement>('.fp-content-table');
  if (!dom || !body || dom.getBoundingClientRect().height / scale <= contentHeight) return [unit];
  const rows = [...body.rows];
  const units: Unit[] = [];
  const headers: HTMLElement[] = [];
  let through = -1, columns = 0;
  for (const cell of rows[0].cells) columns += cell.colSpan;
  rows.forEach((row, index) => {
    const cells = [...row.cells];
    if (index > through) units.push({ pos: unit.pos, node: unit.node, kind: 'row', columns, row, dom: row, end: row });
    else units[units.length - 1].end = row;
    for (const cell of cells) through = Math.max(through, index + cell.rowSpan - 1);
    if (headers.length === index && units.length === index + 1 && through === index && cells.length && cells.every((cell) => cell.scope === 'col')) headers.push(row);
  });
  const height = headers.reduce((sum, row) => sum + row.getBoundingClientRect().height / scale, 0);
  if (headers.length && headers.length < units.length && height < contentHeight / 2) {
    // The headers stay with the first rows below them.
    const [, ...rest] = units.splice(0, headers.length + 1);
    units.unshift({ ...unit, kind: 'row', dom, end: (rest.at(-1) ?? unit).end });
    for (const { row } of units.slice(1)) repeatAt.set(row!, { headers, height });
  } else units[0] = { ...unit, kind: 'row', dom, end: units[0].end };
  // The line below the table stays with the last rows.
  units[units.length - 1].end = dom;
  return units;
}

interface LineBox {
  top: number;
  bottom: number;
}

/** Visual line boxes of a text block, in editor coordinates. Floated images are ignored. */
function lineBoxes(dom: HTMLElement, toY: (v: number) => number): LineBox[] {
  const rects: LineBox[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      if (!n.nodeValue) continue;
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) if (r.height > 0) rects.push({ top: toY(r.top), bottom: toY(r.bottom) });
    } else if (['IMG','CANVAS'].includes((n as HTMLElement).tagName)) {
      const img = n as HTMLImageElement;
      if (img.classList.contains('fp-img-left') || img.classList.contains('fp-img-right')) continue;
      const r = img.getBoundingClientRect();
      if (r.height > 0) rects.push({ top: toY(r.top), bottom: toY(r.bottom) });
    }
  }
  rects.sort((a, b) => a.top - b.top);
  const lines: LineBox[] = [];
  for (const r of rects) {
    const last = lines[lines.length - 1];
    if (last && (r.top + r.bottom) / 2 < last.bottom) {
      last.top = Math.min(last.top, r.top);
      last.bottom = Math.max(last.bottom, r.bottom);
    } else lines.push({ ...r });
  }
  return lines;
}

/** The first document position whose character is drawn below `afterY` within a text block. */
function lineStartPos(view: EditorView, blockPos: number, node: PMNode, afterY: number, toY: (v: number) => number): number {
  let lo = blockPos + 1;
  let hi = blockPos + 1 + node.content.size;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let c: { top: number; bottom: number };
    try {
      c = view.coordsAtPos(mid, 1);
    } catch {
      return -1;
    }
    if (toY((c.top + c.bottom) / 2) > afterY) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export interface LayoutResult {
  decorations: Decoration[];
  rowGaps: RowGap[];
  pageCount: number;
  pageStarts: number[];
  geometry?: PageGeometry[];
}

/** Measures the view (which must currently have no spacers) and computes the spacers needed. */
export function computeLayout(view: EditorView, g: PageGeometry, gap: number): LayoutResult {
  const doc = view.state.doc;
  const root = view.dom as HTMLElement;
  const rootRect = root.getBoundingClientRect();
  const scale = root.offsetHeight ? rootRect.height / root.offsetHeight || 1 : 1;
  const toY = (v: number) => (v - rootRect.top) / scale;
  const geometry = [g];
  let current = g;
  let next = g;
  let pageTop = 0;
  const nextTop = () => pageTop + current.height + gap + next.marginTop - current.marginTop;
  const advance = () => {
    pageTop = nextTop();
    current = next;
    geometry.push(current);
  };
  const TOL = 1.5;

  const decorations: Decoration[] = [];
  const rowGaps: RowGap[] = [];
  /** The row of a closed element that is being placed. */
  let row: HTMLTableRowElement | undefined;
  const pageStarts = [0];
  let page = 0;
  let shift = 0;
  let forceNext = false;

  const repeatAt = new Map<number | HTMLElement, {headers: HTMLElement[], height: number}>();
  const addSpacer = (anchor: number, height: number, inline: boolean, columns?: number) => {
    height = Math.max(0, height);
    const key = `pg${columns ?? (inline ? 'i' : 'b')}-${Math.round(height)}`;
    const repeat = repeatAt.get(row ?? anchor);
    if (row) rowGaps.push({ row, height, columns: columns!, headers: repeat?.headers ?? [] });
    else decorations.push(
      Decoration.widget(anchor, () => columns ? rowSpacer(height, columns) : inline ? inlineSpacer(height) : blockSpacer(height), {
        side: -10000,
        key,
        ignoreSelection: true,
        marks: [],
      }),
    );
    shift += height;
    // Repeat leading header rows only in the rendered view. Negative sides put
    // them between the page gap and the first editable row of the new page.
    if (repeat) {
      if (!row) repeat.headers.forEach((header,index) => {
        decorations.push(Decoration.widget(anchor, () => continuedRow(header), {side:index-repeat.headers.length, ignoreSelection:true, marks:[]}));
      });
      shift += repeat.height;
    }
    advance();
    page++;
    pageStarts.push(anchor);
  };

  /** Places a block whose top is `top`: if it falls in a margin or gap, pushes it to the next page. */
  const settle = (top: number, anchor: number, columns?: number): number => {
    while (top >= nextTop()) {
      advance();
      page++;
      pageStarts.push(anchor);
    }
    if (top - pageTop > current.contentHeight - TOL) {
      addSpacer(anchor, nextTop() - top, false, columns);
      return pageTop + (repeatAt.get(row ?? anchor)?.height ?? 0);
    }
    return top;
  };

  let section = g;
  const units = layoutUnits(doc).flatMap(unit => {
    if (unit.kind === 'break' && unit.node.attrs.section) section = pageGeometry(unit.node.attrs.section);
    if (unit.node.type.name === CONTENT_NODE) return contentRows(unit, view, section.contentHeight, scale, repeatAt);
    if (unit.kind !== 'table') return [unit];
    const table = view.nodeDOM(unit.pos) as HTMLElement | null;
    if (!table || table.getBoundingClientRect().height / scale <= section.contentHeight) return [unit];
    // A row boundary is safe only if no cell spans across it.
    const rows: Unit[] = [];
    // Keep every group of overlapping vertical merges on a single page.
    let through = -1;
    unit.node.forEach((node, offset, index) => {
      const newGroup = index > through;
      let columns = 0;
      node.forEach(cell => {
        columns += cell.attrs.colspan;
        through = Math.max(through, index + cell.attrs.rowspan - 1);
      });
      const pos = unit.pos + offset + 1;
      if (newGroup) rows.push({node, pos, kind:'row', columns});
      else rows[rows.length - 1].lastRow = pos;
    });
    const headers: HTMLElement[] = [];
    let height = 0;
    for (const row of rows) {
      if (row.lastRow !== undefined || !row.node.childCount) break;
      let allHeaders = true;
      row.node.forEach(cell => { if (cell.type.name !== 'table_header') allHeaders = false; });
      if (!allHeaders) break;
      const dom = view.nodeDOM(row.pos) as HTMLElement | null;
      if (!dom) break;
      headers.push(dom);
      height += dom.getBoundingClientRect().height / scale;
    }
    if (headers.length && height < section.contentHeight) {
      // Avoid orphaning the initial header when the first group fits under it.
      const firstBody = rows[headers.length];
      if (firstBody) {
        const end = view.nodeDOM(firstBody.lastRow ?? firstBody.pos) as HTMLElement | null;
        if (end && (end.getBoundingClientRect().bottom - headers[0].getBoundingClientRect().top) / scale <= section.contentHeight) {
          rows[0].lastRow = firstBody.lastRow ?? firstBody.pos;
          rows.splice(1,headers.length);
          for (const row of rows.slice(1)) repeatAt.set(row.pos,{headers,height});
          return rows;
        }
      }
      for (const row of rows.slice(headers.length)) repeatAt.set(row.pos,{headers,height});
    }
    return rows;
  });
  for (const unit of units) {
    row = unit.row;
    const dom = unit.dom ?? view.nodeDOM(unit.pos) as HTMLElement | null;
    if (!dom || dom.nodeType !== 1) continue;
    const rect = dom.getBoundingClientRect();
    let top = toY(rect.top) + shift;
    const end = unit.end ?? (unit.lastRow === undefined ? null : view.nodeDOM(unit.lastRow) as HTMLElement | null);
    let bottom = toY(end?.getBoundingClientRect().bottom ?? rect.bottom) + shift;
    // Floating images extend beyond their paragraph's normal flow box.
    if (unit.kind === 'text' && unit.node.childCount) {
      for (const image of dom.querySelectorAll('.fp-image-left,.fp-image-right')) {
        bottom = Math.max(bottom, toY(image.getBoundingClientRect().bottom) + shift);
      }
    }
    const anchor = spacerAnchor(doc, unit.pos);
    const repeat = repeatAt.get(row ?? anchor);
    if (repeat && repeat.height + bottom - top > next.contentHeight) repeatAt.delete(row ?? anchor);

    if (forceNext) {
      forceNext = false;
      const target = nextTop();
      if (top < target) {
        const moveBy = target - top;
        addSpacer(anchor, moveBy, false, unit.columns);
        top += moveBy;
        bottom += moveBy;
      } else {
        const before = shift;
        top = settle(top, anchor, unit.columns);
        bottom += shift - before;
      }
    } else {
      const before = shift;
      top = settle(top, anchor, unit.columns);
      bottom += shift - before;
    }

    if (unit.kind === 'break') {
      if (unit.node.attrs.section) next = pageGeometry(unit.node.attrs.section);
      forceNext = true;
      continue;
    }

    const limit = () => pageTop + current.contentHeight;
    if (bottom <= limit() + TOL) continue;

    const atPageTop = top <= pageTop + TOL;
    if (unit.kind !== 'text' || (bottom - top <= current.contentHeight && dom.querySelector('.fp-image-left,.fp-image-right'))) {
      if (!atPageTop && bottom - top <= current.contentHeight) {
        addSpacer(anchor, nextTop() - top, false, unit.columns);
      }
      continue;
    }

    // Split a paragraph between lines.
    const startShift = shift;
    const lines = lineBoxes(dom, toY);
    if (!lines.length) {
      if (!atPageTop) addSpacer(anchor, nextTop() - top, false);
      continue;
    }
    let first = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].bottom + shift <= limit() + TOL) continue;
      if (i === 0) {
        if (top > pageTop + TOL) addSpacer(anchor, nextTop() - top, false);
        continue;
      }
      // Leave at least two lines of a paragraph on each side of a page boundary where they fit.
      let split = lines.length - i === 1 ? i - 1 : i;
      if (split - first < 2) {
        if (first === 0 && shift === startShift && top > pageTop + TOL) {
          addSpacer(anchor, nextTop() - top, false);
          i = -1;
          continue;
        }
        split = i;
      }
      const naturalPrevBottom = lines[split - 1].bottom;
      const pos = lineStartPos(view, unit.pos, unit.node, naturalPrevBottom, toY);
      if (pos <= unit.pos + 1 || pos >= unit.pos + 1 + unit.node.content.size) {
        if (shift === startShift && top > pageTop + TOL) addSpacer(anchor, nextTop() - top, false);
        break;
      }
      addSpacer(pos, nextTop() - (lines[split].top + shift), true);
      first = i = split;
    }
  }

  return { decorations, rowGaps, pageCount: page + 1, pageStarts, geometry };
}

export function createPagination(options: PaginationOptions) {
  let frame = 0;
  let viewRef: EditorView | null = null;

  const run = (view: EditorView) => {
    if (view.isDestroyed) return;
    if (view.composing) {
      schedule(view);
      return;
    }
    const current = paginationKey.getState(view.state)!;
    const g = pageGeometry(view.state.doc.attrs.page as PageSetup);
    // Size each section before measuring its line breaks. Preserve these decorations
    // while adding spacer widgets so the measurement and the edited view agree.
    const dimensions: Decoration[] = [];
    let section = g;
    view.state.doc.forEach((node,pos)=>{
      if (node.type.name === 'page_break' && node.attrs.section) section = pageGeometry(node.attrs.section);
      else if (section !== g) dimensions.push(Decoration.node(pos, pos+node.nodeSize, {
        style: `width:${section.contentWidth}px;position:relative;left:${section.marginLeft-g.marginLeft}px`,
      }));
    });
    if (current.decorations !== DecorationSet.empty || dimensions.length) {
      const decorations = DecorationSet.create(view.state.doc, dimensions.slice());
      view.dispatch(view.state.tr.setMeta(paginationKey, {...current, decorations}).setMeta('addToHistory', false));
    }
    removeRowGaps(view.dom);
    const result = computeLayout(view, g, options.gap);
    for (const { row, height, columns, headers } of result.rowGaps) row.before(rowSpacer(height, columns), ...headers.map(continuedRow));
    const decorations = DecorationSet.create(view.state.doc, [...dimensions,...result.decorations]);
    view.dispatch(
      view.state.tr
        .setMeta(paginationKey, { decorations, pageCount: result.pageCount, pageStarts: result.pageStarts, geometry: result.geometry })
        .setMeta('addToHistory', false),
    );
    options.onLayout?.(paginationKey.getState(view.state)!);
  };

  const schedule = (view: EditorView) => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      run(view);
    });
  };

  const plugin = new Plugin<PaginationState>({
    key: paginationKey,
    state: {
      init: () => ({ decorations: DecorationSet.empty, pageCount: 1, pageStarts: [0] }),
      apply(tr, value) {
        const meta = tr.getMeta(paginationKey);
        if (meta?.clear) return { ...value, decorations: DecorationSet.empty };
        if (meta?.decorations) return meta as PaginationState;
        if (tr.docChanged) return { ...value, decorations: value.decorations.map(tr.mapping, tr.doc) };
        return value;
      },
    },
    props: {
      decorations: (state: EditorState) => paginationKey.getState(state)!.decorations,
    },
    view(view) {
      viewRef = view;
      const onLoad = (e: Event) => {
        if ((e.target as HTMLElement).tagName === 'IMG' && !(e.target as HTMLElement).closest('.fp-table-continued')) schedule(view);
      };
      view.dom.addEventListener('load', onLoad, true);
      const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
      const onFonts = () => schedule(view);
      fonts?.addEventListener?.('loadingdone', onFonts);
      fonts?.ready.then(onFonts);
      schedule(view);
      return {
        update(v, prev) {
          if (v.state.doc !== prev.doc) schedule(v);
        },
        destroy() {
          cancelAnimationFrame(frame);
          frame = 0;
          view.dom.removeEventListener('load', onLoad, true);
          fonts?.removeEventListener?.('loadingdone', onFonts);
          viewRef = null;
        },
      };
    },
  });

  return {
    plugin,
    options,
    /** Re-runs layout synchronously (e.g. before printing). */
    relayout() {
      if (viewRef) {
        cancelAnimationFrame(frame);
        frame = 0;
        run(viewRef);
      }
    },
    schedule() {
      if (viewRef) schedule(viewRef);
    },
  };
}

export type Pagination = ReturnType<typeof createPagination>;

/** The page index containing document position `pos`. */
export function pageOfPos(state: PaginationState, pos: number): number {
  let p = 0;
  for (let i = 1; i < state.pageStarts.length; i++) if (state.pageStarts[i] <= pos) p = i;
  return p;
}
