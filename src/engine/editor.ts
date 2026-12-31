import { hasTable, pastedMarkup } from './paste';
import { styledParser } from './styles';
/**
 * EditorController: owns the ProseMirror view and exposes a small, framework-neutral API.
 * The Svelte UI talks to the editor only through this class and the commands in ./commands.
 */
import { EditorState, NodeSelection, Selection, TextSelection, type Command, type Plugin, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, redo, undoDepth, redoDepth, closeHistory } from 'prosemirror-history';
import { dropCursor } from 'prosemirror-dropcursor';
import { GapCursor, gapCursor } from 'prosemirror-gapcursor';
import { columnResizing, tableEditing, fixTables } from 'prosemirror-tables';
import { Slice, type Node as PMNode } from 'prosemirror-model';
import { picturesStored, storedPictures } from '../model/raster';
import { schema } from '../model/schema';
import { inSmallSteps, refusal, storedSlice } from '../model/stored';
import { autoformat } from './inputRules';
import { baseKeys, leaveWithEscape, structuralKeymap } from './keymap';
import { findPlugin } from './find';
import { commentsPlugin } from './comments';
import { createPagination, paginationKey, type PaginationState } from './pagination';
import { ImageView } from './imageView';
import { ContentView, type ContentAction } from './contentView';
import { ContentSources } from '../../../sdk-typescript/src/content-sources';
import { CONTENT_NODE, MAX_CONTENTS, tooManyContents } from '../model/content';
import { contentLimits } from '../../../sdk-typescript/src/content';
import { toggleChecked } from './commands';
import { keptPassage, type Kept } from './rewrite';

/** Marks an edit that Undo takes back alone. */
const OWN_STEP = 'documents-own-step';

export interface EditorOptions {
  doc: PMNode;
  /** Extra plugins placed before the built-in ones (e.g. the app's shortcut keymap). */
  plugins?: Plugin[];
  editable?: () => boolean;
  spellcheck?: boolean;
  nativeImages?: boolean;
  reviewTransaction?: (state: EditorState, tr: Transaction) => Transaction | null;
  onTransaction?: (tr: Transaction, state: EditorState) => void;
  onLayout?: (layout: PaginationState) => void;
  /** Called for image files pasted or dropped; resolve with nothing to ignore. */
  onImageFiles?: (files: File[], pos: number | null) => void;
  onContextMenu?: (event: MouseEvent) => void;
  /** Pictures in pasted content that cannot be stored were left out. */
  onPicturesLeft?: (count: number) => void;
  /** An edit of this member was not made, because the document would have too much content of other applications. */
  onTooManyContents?: (undoing: boolean) => void;
  /** What other applications offer for content in this document. */
  contents?: ContentSources;
  onContentAction?: ContentAction;
  /** Pasted content with pictures was not inserted: another document is open now, or this one cannot be edited any more. */
  onNotInserted?: () => void;
  /** An edit was not made because the service would refuse it. Without this, edits are not checked. */
  onRefused?: (reason: 'size' | 'content', undoing: boolean) => void;
  /** Gap between pages in px. */
  pageGap?: number;
}

export function createEditorState(doc: PMNode, plugins: Plugin[]): EditorState {
  let state = EditorState.create({ doc, plugins });
  const fix = fixTables(state);
  if (fix) state = state.apply(fix.setMeta('addToHistory', false));
  return state;
}

/** After a paste, a block without text can be selected: the new one, or its neighbor. The next paste would replace it. */
function leaveContent(tr: Transaction) {
  const { selection } = tr;
  if (!(selection instanceof NodeSelection) || !selection.node.isBlock) return;
  let neighbor = false;
  tr.before.descendants((node) => { neighbor ||= node === selection.node; });
  tr.setSelection(new GapCursor(neighbor ? selection.$from : selection.$to));
}

export class EditorController {
  readonly view: EditorView;
  readonly pagination;
  private plugins: Plugin[];
  private opened = 0;
  /** Places that move with the edits made meanwhile. */
  private places = new Set<{ at: Kept<unknown>; end: number }>();

  constructor(mount: HTMLElement, private opts: EditorOptions) {
    this.pagination = createPagination({ gap: opts.pageGap ?? 16, onLayout: opts.onLayout });
    this.plugins = [
      ...(opts.plugins ?? []),
      history({ depth: 500, newGroupDelay: 600 }),
      autoformat(),
      leaveWithEscape(),
      structuralKeymap(),
      baseKeys(),
      dropCursor({ color: 'var(--fp-accent)', width: 2 }),
      gapCursor(),
      columnResizing({ cellMinWidth: 32 }),
      tableEditing(),
      findPlugin(),
      commentsPlugin(),
      this.pagination.plugin,
    ];
    const contents = opts.contents ?? new ContentSources();
    this.view = new EditorView(mount, {
      state: createEditorState(opts.doc, this.plugins),
      editable: () => (opts.editable ? opts.editable() : true),
      attributes: { spellcheck: String(opts.spellcheck ?? true), class: 'fp-editor', 'aria-label': 'Document text', role: 'textbox', 'aria-multiline': 'true',
        'aria-description': 'Tab indents or moves to the next table cell. To leave the text, press Escape and then Tab.' },
      nodeViews: {
        image: (node, view, getPos) => new ImageView(node, view, getPos, opts.nativeImages),
        [CONTENT_NODE]: (node) => new ContentView(node, contents, () => this.pagination.schedule(), opts.onContentAction),
      },
      dispatchTransaction: (transaction) => {
        let tr = opts.reviewTransaction ? opts.reviewTransaction(this.view.state, transaction) : transaction;
        if (!tr) return;
        // After the review, which can make a new transaction.
        if (transaction.getMeta(OWN_STEP)) closeHistory(tr);
        // Edits of others are stored already.
        const own = !tr.getMeta('collab$');
        const checked = !!opts.onRefused && own;
        if (checked) tr = inSmallSteps(this.view.state, tr);
        if (tr.docChanged && tr.getMeta('uiEvent') === 'paste') leaveContent(tr);
        const { state, transactions } = this.view.state.applyTransaction(tr);
        const undoing = !!tr.getMeta('history$');
        // Too many elements would keep the service from storing the document. Others can add some at the same time, so what
        // is pasted or comes back with Undo stops earlier.
        const most = undoing || ['paste', 'drop'].includes(tr.getMeta('uiEvent')) ? contentLimits.elements : MAX_CONTENTS;
        // The last checks before an edit is sent.
        const many = own && tooManyContents(this.view.state.doc, state.doc, most);
        const reason = checked && !many && state.doc !== this.view.state.doc ? refusal(this.view.state.doc, state.doc, transactions.flatMap(({ steps }) => steps)) : null;
        if (many || reason) {
          // Takes back what the browser has already drawn.
          this.view.updateState(this.view.state);
          if (many) opts.onTooManyContents?.(undoing);
          else opts.onRefused!(reason!, undoing);
          return;
        }
        for (const place of this.places) for (const { mapping } of transactions) Object.assign(place, { at: place.at.map(mapping), end: mapping.map(place.end) });
        this.view.updateState(state);
        opts.onTransaction?.(tr, state);
      },
      clipboardParser: styledParser,
      transformPastedHTML: pastedMarkup,
      transformPasted: (slice, view) => storedSlice(slice, view.state.selection.$from.depth, !opts.nativeImages),
      handlePaste: (view, event, slice) => {
        const html = event.clipboardData?.getData('text/html') ?? '';
        const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles && !hasTable(html)) {
          opts.onImageFiles(files, null);
          return true;
        }
        return this.convertPictures(slice, null);
      },
      handleDrop: (view, event, slice, moved) => {
        const files = Array.from((event as DragEvent).dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles) {
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          opts.onImageFiles(files, pos);
          return true;
        }
        return !moved && this.convertPictures(slice, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null);
      },
      handleDOMEvents: {
        mousedown: (view, event) => {
          const target = event.target as HTMLElement;
          // Clicking a checklist box toggles it.
          if (target.tagName === 'LI' && target.parentElement?.dataset.style === 'check') {
            const rect = target.getBoundingClientRect();
            const first = target.firstElementChild as HTMLElement | null;
            const textLeft = first ? first.getBoundingClientRect().left : rect.left + 24;
            if (event.clientX < textLeft) {
              event.preventDefault();
              if (!view.editable) return true;
              const pos = view.posAtDOM(target, 0) - 1;
              toggleChecked(pos)(view.state, view.dispatch);
              return true;
            }
          }
          return false;
        },
        contextmenu: (_view, event) => {
          if (opts.onContextMenu) {
            event.preventDefault();
            opts.onContextMenu(event);
            return true;
          }
          return false;
        },
      },
    });
  }

  /** Remembers where to insert something that is not there yet. The returned function gives the place once, or null if it is gone. */
  hold(pos: number | null = null): () => Selection | null {
    const { doc, selection } = this.view.state;
    const wanted = pos === null ? selection : TextSelection.near(doc.resolve(pos));
    return this.keep(wanted.getBookmark(), wanted.to);
  }

  /** The same for text that will be replaced. Null also if anybody has changed it. */
  holdPassage(from: number, to: number): () => { from: number; to: number } | null {
    return this.keep(keptPassage(this.view.state.doc, from, to), to);
  }

  private keep<T>(at: Kept<T>, end: number): () => T | null {
    const target = { at, end };
    this.places.add(target);
    return () => this.places.delete(target) && !this.view.isDestroyed && this.view.editable ? target.at.resolve(this.view.state.doc) : null;
  }

  /** Pastes the content once its pictures have the form that the service stores. False if they have it already. */
  private convertPictures(slice: Slice, pos: number | null): boolean {
    if (!this.opts.nativeImages || picturesStored(slice.content)) return false;
    const { view } = this, place = this.reserve(pos);
    void storedPictures(slice.content).then(({ content, left }) => {
      const stored = new Slice(content, slice.openStart, slice.openEnd);
      const inserted = place.insert(() => {
        // Cells replace cells, as with every other paste.
        if (!view.someProp('handlePaste', handle => handle(view, new ClipboardEvent('paste'), stored)))
          view.dispatch(view.state.tr.replaceSelection(stored).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
      });
      if (!inserted) this.opts.onNotInserted?.();
      else if (left) this.opts.onPicturesLeft?.(left);
    }).finally(place.release);
    return true;
  }

  /**
   * Keeps the place for something that takes time to prepare: a position, or the selection. `insert` selects the place and
   * calls `put`. It returns false, and does nothing, when another document is open or the text cannot be edited any more.
   * What was selected is replaced only if it is still the same. Otherwise the new content goes behind it.
   */
  reserve(pos: number | null) {
    const { view, opened } = this, { doc, selection } = view.state;
    const kept = (at: Selection) => ({ at: at.getBookmark(), end: at.$to.pos });
    const hold = (at: Selection) => { const place = kept(at); this.places.add(place); return place; };
    const wanted = pos === null ? selection : TextSelection.near(doc.resolve(Math.min(pos, doc.content.size)));
    const place = hold(wanted), before = hold(selection);
    // What is dropped on a line or an inserted element does not replace it.
    let replaced = pos === null ? wanted.content() : Slice.empty;
    // Always a cursor. After a block without text it stands between the blocks, since the nearest selection would be that block.
    const behind = (end: number) => {
      const $end = view.state.doc.resolve(end), near = Selection.near($end, -1);
      return near.empty ? near : new GapCursor($end);
    };
    return {
      insert: (put: () => void): boolean => {
        // `view.editable` can still have the answer of the last update.
        if (view.isDestroyed || opened !== this.opened || this.opts.editable?.() === false) return false;
        // Somebody who went on elsewhere in the text keeps the cursor there.
        const elsewhere = view.state.selection.eq(before.at.resolve(view.state.doc)) ? null : hold(view.state.selection);
        // The mapped selection also covers what was written into it or in its place, and that must stay.
        const chosen = place.at.resolve(view.state.doc);
        view.dispatch(view.state.tr.setSelection(chosen.content().eq(replaced) ? chosen : behind(place.end)));
        put();
        Object.assign(place, kept(behind(view.state.selection.$to.pos)));
        replaced = Slice.empty;
        if (elsewhere) {
          view.dispatch(view.state.tr.setSelection(elsewhere.at.resolve(view.state.doc)).scrollIntoView());
          this.places.delete(elsewhere);
        }
        return true;
      },
      release: () => { this.places.delete(place); this.places.delete(before); },
    };
  }

  get state(): EditorState {
    return this.view.state;
  }

  /**
   * Runs a command against the current state. Returns whether it applied. Each command run this way is
   * its own undo step (typing is still grouped by the history plugin).
   */
  run(cmd: Command, focus = true): boolean {
    const ok = cmd(this.view.state, (tr) => this.view.dispatch(tr.docChanged ? tr.setMeta(OWN_STEP, true) : tr), this.view);
    if (focus && !this.view.hasFocus()) this.view.focus();
    return ok;
  }

  can(cmd: Command): boolean {
    return cmd(this.view.state, undefined, this.view);
  }

  undo = () => this.run(undo);
  redo = () => this.run(redo);
  canUndo = () => undoDepth(this.view.state) > 0;
  canRedo = () => redoDepth(this.view.state) > 0;

  /** Replaces the document and clears the undo history (used when opening a different document). */
  setDocument(doc: PMNode, plugins: Plugin[] = []) {
    this.opts.contents?.clear();
    this.opened++;
    this.places.clear();
    this.view.updateState(createEditorState(doc, [...plugins, ...this.plugins]));
    this.opts.onTransaction?.(this.view.state.tr, this.view.state);
  }

  setSpellcheck(on: boolean) {
    this.view.dom.setAttribute('spellcheck', String(on));
  }

  /** Re-evaluates `editable` and redraws. */
  refresh() {
    this.view.setProps({});
  }

  get layout(): PaginationState {
    return paginationKey.getState(this.view.state)!;
  }

  focus() {
    this.view.focus();
  }

  destroy() {
    this.view.destroy();
  }
}

export { undo, redo, schema };
