import { StyledParser, convertPictures, hasOtherPictures, hasTable, levels, pastedMarkup } from './paste';
/**
 * EditorController: owns the ProseMirror view and exposes a small, framework-neutral API.
 * The Svelte UI talks to the editor only through this class and the commands in ./commands.
 */
import { EditorState, TextSelection, type Selection, type SelectionBookmark, type Command, type Plugin, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history, undo, redo, undoDepth, redoDepth, closeHistory } from 'prosemirror-history';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { columnResizing, tableEditing, fixTables } from 'prosemirror-tables';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { schema } from '../model/schema';
import { autoformat } from './inputRules';
import { baseKeys, leaveWithEscape, structuralKeymap } from './keymap';
import { findPlugin } from './find';
import { commentsPlugin } from './comments';
import { createPagination, paginationKey, type PaginationState } from './pagination';
import { ImageView } from './imageView';
import { ContentView, type ContentAction } from './contentView';
import { ContentSources } from '../../../sdk-typescript/src/content-sources';
import { CONTENT_NODE, countContents } from '../model/content';
import { contentLimits } from '../../../sdk-typescript/src/content';
import { toggleChecked } from './commands';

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
  /** Nothing was pasted, because the document would have too much content of other applications. */
  onTooManyContents?: () => void;
  /** What other applications offer for content in this document. */
  contents?: ContentSources;
  onContentAction?: ContentAction;
  /** Gap between pages in px. */
  pageGap?: number;
}

/** The service stores at most this many levels. */
const MAX_LEVELS = 48;

export function createEditorState(doc: PMNode, plugins: Plugin[]): EditorState {
  let state = EditorState.create({ doc, plugins });
  const fix = fixTables(state);
  if (fix) state = state.apply(fix.setMeta('addToHistory', false));
  return state;
}

export class EditorController {
  readonly view: EditorView;
  readonly pagination;
  private plugins: Plugin[];
  /** Where markup goes that is still being prepared. */
  private readonly pasting = new Set<{ at: SelectionBookmark }>();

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
        const tr = opts.reviewTransaction ? opts.reviewTransaction(this.view.state, transaction) : transaction;
        if (!tr) return;
        // Too many elements would keep the service from storing the document.
        if (['paste', 'drop'].includes(tr.getMeta('uiEvent')) && countContents(tr.doc) > contentLimits.elements && countContents(tr.doc) > countContents(this.view.state.doc)) {
          opts.onTooManyContents?.();
          return;
        }
        const state = this.view.state.apply(tr);
        for (const target of this.pasting) target.at = target.at.map(tr.mapping);
        this.view.updateState(state);
        opts.onTransaction?.(tr, state);
      },
      transformPastedHTML: pastedMarkup,
      clipboardParser: StyledParser.for(schema),
      transformPasted: (slice, view) => {
        if (view.state.selection.$from.depth + levels(slice.content) <= MAX_LEVELS) return slice;
        const lines = slice.content.textBetween(0, slice.content.size, '\n', (leaf) => (leaf.type.name === 'hard_break' ? '\n' : '')).split('\n');
        return new Slice(Fragment.from(lines.map((line) => schema.node('paragraph', null, line ? schema.text(line) : undefined))), 1, 1);
      },
      handlePaste: (view, event) => {
        const html = event.clipboardData?.getData('text/html') ?? '';
        const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles && !hasTable(html)) {
          opts.onImageFiles(files, null);
          return true;
        }
        if (!opts.nativeImages || !hasOtherPictures(html)) return false;
        void this.pasteMarkup(html);
        return true;
      },
      handleDrop: (view, event) => {
        const html = view.dragging ? '' : ((event as DragEvent).dataTransfer?.getData('text/html') ?? '');
        const files = Array.from((event as DragEvent).dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles) {
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          opts.onImageFiles(files, pos);
          return true;
        }
        if (opts.nativeImages && hasOtherPictures(html)) {
          void this.pasteMarkup(html, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
          return true;
        }
        return false;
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
  hold(): () => Selection | null {
    const target = { at: this.view.state.selection.getBookmark() };
    this.pasting.add(target);
    return () => this.pasting.delete(target) && !this.view.isDestroyed && this.view.editable ? target.at.resolve(this.view.state.doc) : null;
  }

  /** Pastes markup after its pictures have the form that the service stores. It goes where the member pasted it, whatever is selected by then. */
  async pasteMarkup(html: string, pos?: number) {
    const { doc, selection } = this.view.state;
    const target = { at: (pos === undefined ? selection : TextSelection.near(doc.resolve(pos))).getBookmark() };
    this.pasting.add(target);
    let left = 0;
    if (this.opts.nativeImages && hasOtherPictures(html)) ({ html, left } = await convertPictures(html));
    // Not when another document has been opened.
    if (!this.pasting.delete(target) || this.view.isDestroyed || !this.view.editable) return;
    const { tr } = this.view.state;
    this.view.dispatch(tr.setSelection(target.at.resolve(tr.doc)));
    this.view.focus();
    this.view.pasteHTML(html);
    if (left) this.opts.onPicturesLeft?.(left);
  }

  get state(): EditorState {
    return this.view.state;
  }

  /**
   * Runs a command against the current state. Returns whether it applied. Each command run this way is
   * its own undo step (typing is still grouped by the history plugin).
   */
  run(cmd: Command, focus = true): boolean {
    const ok = cmd(this.view.state, (tr) => this.view.dispatch(tr.docChanged ? closeHistory(tr) : tr), this.view);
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
    this.pasting.clear();
    this.opts.contents?.clear();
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
