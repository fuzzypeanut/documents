import { inertMarkup } from '../model/input';
import { styledParser } from './styles';
/**
 * EditorController: owns the ProseMirror view and exposes a small, framework-neutral API.
 * The Svelte UI talks to the editor only through this class and the commands in ./commands.
 */
import { EditorState, TextSelection, type Command, type Plugin, type Selection, type SelectionBookmark, type Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { applyKeepingOthers, othersPlugin } from './others';
import { history, undo, redo, undoDepth, redoDepth, closeHistory } from 'prosemirror-history';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { columnResizing, tableEditing, fixTables } from 'prosemirror-tables';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { picturesStored, storedPictures } from '../model/raster';
import { schema } from '../model/schema';
import { inSmallSteps, refusal, storedSlice } from '../model/stored';
import { autoformat } from './inputRules';
import { baseKeys, leaveWithEscape, structuralKeymap } from './keymap';
import { findPlugin } from './find';
import { commentsPlugin } from './comments';
import { createPagination, paginationKey, type PaginationState } from './pagination';
import { ImageView } from './imageView';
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
  /** Pasted content with pictures was not inserted: another document is open now, or this one cannot be edited any more. */
  onNotInserted?: () => void;
  /** An edit was not made because the service would refuse it. Without this, edits are not checked. */
  onRefused?: (reason: 'size' | 'content' | 'others', undoing: boolean) => void;
  /** Gap between pages in px. */
  pageGap?: number;
}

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
  private opened = 0;
  private enterPressed = false;
  /** Places that move with the edits made meanwhile. */
  private places = new Set<{ at: SelectionBookmark }>();

  constructor(mount: HTMLElement, private opts: EditorOptions) {
    this.pagination = createPagination({ gap: opts.pageGap ?? 16, onLayout: opts.onLayout });
    this.plugins = [
      ...(opts.plugins ?? []),
      history({ depth: 500, newGroupDelay: 600 }),
      othersPlugin(),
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
    this.view = new EditorView(mount, {
      state: createEditorState(opts.doc, this.plugins),
      editable: () => (opts.editable ? opts.editable() : true),
      attributes: (): Record<string, string> => ({ id: 'fp-document-text', spellcheck: String(opts.spellcheck ?? true), class: 'fp-editor', 'aria-label': 'Document text', role: 'textbox', 'aria-multiline': 'true',
        // Text that cannot be edited gets the keyboard focus only with a tabindex.
        ...(!opts.editable || opts.editable() ? { 'aria-description': 'Tab indents or moves to the next table cell. To leave the text, press Escape and then Tab.' } :
          { 'aria-readonly': 'true', tabindex: '0' }) }),
      nodeViews: {
        image: (node, view, getPos) => new ImageView(node, view, getPos, opts.nativeImages),
      },
      dispatchTransaction: (transaction) => {
        let tr = opts.reviewTransaction ? opts.reviewTransaction(this.view.state, transaction) : transaction;
        if (!tr) return;
        // Edits of others are stored already.
        const checked = !!opts.onRefused && !tr.getMeta('collab$');
        if (checked) tr = inSmallSteps(this.view.state, tr);
        const { state, transactions } = applyKeepingOthers(this.view.state, tr);
        if (!transactions.length && tr.getMeta('history$')) return void opts.onRefused?.('others', true);
        // The last check before an edit is sent.
        if (checked && state.doc !== this.view.state.doc) {
          const reason = refusal(this.view.state.doc, state.doc, transactions.flatMap(({ steps }) => steps));
          if (reason) {
            // Takes back what the browser has already drawn.
            this.view.updateState(this.view.state);
            opts.onRefused!(reason, !!tr.getMeta('history$'));
            return;
          }
        }
        for (const place of this.places) for (const { mapping } of transactions) place.at = place.at.map(mapping);
        this.view.updateState(state);
        opts.onTransaction?.(tr, state);
      },
      clipboardParser: styledParser,
      // Plain text has one line for each paragraph, in both directions. ProseMirror would write two and leave out empty ones.
      clipboardTextSerializer: slice => slice.content.textBetween(0, slice.content.size, '\n'),
      clipboardTextParser: (text, $context) => {
        // A suggestion is not a format. Marks that markup cannot give are left out, as in ProseMirror's own way.
        const marks = $context.marks().filter(mark => mark.type.spec.parseDOM);
        return new Slice(Fragment.from(text.split(/\r\n?|\n/).map(line =>
          schema.nodes.paragraph.create(null, line ? schema.text(line, marks) : null))), 1, 1);
      },
      transformPastedHTML: html => {
        const template = document.createElement('template');
        try { template.content.append(inertMarkup(html)); } catch { return ''; }
        return template.innerHTML;
      },
      transformPasted: (slice, view) => storedSlice(slice, view.state.selection.$from.depth, !opts.nativeImages),
      handlePaste: (view, event, slice) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
        if (files.length && opts.onImageFiles) {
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
        // Enter on a button or a link that leads into the text can still be held down here. It must not write lines.
        keydown: (_view, event) => {
          if (event.key !== 'Enter' || !event.repeat) this.enterPressed = event.key === 'Enter';
          else if (!this.enterPressed) event.preventDefault();
          return event.defaultPrevented;
        },
        blur: () => { this.enterPressed = false; return false; },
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
    const hold = (at: Selection) => { const place = { at: at.getBookmark() }; this.places.add(place); return place; };
    const wanted = pos === null ? selection : TextSelection.near(doc.resolve(Math.min(pos, doc.content.size)));
    const place = hold(wanted), before = hold(selection);
    let replaced = wanted.content();
    const behind = ({ $to }: Selection) => TextSelection.near($to, -1);
    return {
      insert: (put: () => void): boolean => {
        // `view.editable` can still have the answer of the last update.
        if (view.isDestroyed || opened !== this.opened || this.opts.editable?.() === false) return false;
        // Somebody who went on elsewhere in the text keeps the cursor there.
        const elsewhere = view.state.selection.eq(before.at.resolve(view.state.doc)) ? null : hold(view.state.selection);
        // The mapped selection also covers what was written into it or in its place, and that must stay.
        const chosen = place.at.resolve(view.state.doc);
        view.dispatch(view.state.tr.setSelection(chosen.content().eq(replaced) ? chosen : behind(chosen)));
        put();
        place.at = behind(view.state.selection).getBookmark();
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
    // ProseMirror moves the focus only into text that can be edited.
    if (!this.view.editable) this.view.dom.focus({ preventScroll: true });
  }

  destroy() {
    this.view.destroy();
  }
}

export { undo, redo, schema };
