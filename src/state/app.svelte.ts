import { attributeImportedReview } from '../integration/office/review';
import { allowReviewDecision, decideChanges, pendingChanges, reviewTransaction, unsupportedSuggestion } from '../engine/review';
import { downloadOriginal } from '../integration/office/common';
import { downloadLayout } from '../integration/office/pdf';
import { untilAvailable } from '../integration/native/availability';
import type { LocalDraftJournal, RecoveredDraft } from '../integration/native/drafts';
import { createCollabConnector } from '../engine/collab';
import { isOutdated } from '../integration/native/collaboration';
import { explained, IMPORT_TIMEOUT, isRefused, isTimeout } from '../integration/native/request';
import { leftPictures, NOT_INSERTED, PICTURE_LIMITS, storedImport, storedPicture } from '../model/raster';
import { DocumentConflict } from '../integration/native/documents';
import { imageSourceAllowed } from '../model/input';
/**
 * Application state and the workflows that tie the editor to the integration services
 * (open/save/autosave, comments, versions, import/export, printing, clipboard).
 */
import { flushSync, tick } from 'svelte';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorController } from '../engine/editor';
import type { PaginationState } from '../engine/pagination';
import { addCommentMark, commentIdsAt, insertImage, removeCommentMark, replaceDocument, setMark, setParagraphAttrs } from '../engine/commands';
import { insertContent, selectedContent, setContent } from '../engine/commands';
import type { ContentAction } from '../engine/contentView';
import { passageText, replacePassage, selectedPassage } from '../engine/rewrite';
import { ContentSources, isContent, problemText, readingText, type Reading } from '../../../sdk-typescript/src/content-sources';
import { CONTENT_NODE, fixedCopy, type InsertedContent } from '../model/content';
import { TOO_MANY_CONTENTS, withinLimit, withoutContent } from '../model/plainContent';
import type { Content, ContentProvider } from '../../../sdk-typescript/src/content';
import { setCommentHighlights } from '../engine/comments';
import { clearFind } from '../engine/find';
import {
  anchoredRange,
  commentRange,
  createStoredDocument,
  docFromJSON,
  docToJSON,
  emptyDoc,
  newId,
  type CommentThread,
  type StoredDocument,
} from '../model/document';
import { pageGeometry, type PageSetup } from '../model/page';
import { schema } from '../model/schema';
import { sampleReport } from '../model/samples';
import type { DocumentFormat, DocumentServices, Role } from '../integration/types';

export type DialogKind =
  | 'link'
  | 'pageSetup'
  | 'indents'
  | 'wordCount'
  | 'shortcuts'
  | 'open'
  | 'share'
  | 'pageNumbers'
  | 'about'
  | 'palette'
  | 'prompt'
  | 'confirm'
  | 'content'
  | 'specialChars';

export interface DialogState {
  kind: DialogKind;
  data?: Record<string, unknown>;
}

/** What the dialog for content of another application asks for. */
export interface ContentRequest {
  mode: 'insert' | 'refresh' | 'fix' | 'edit';
  source: string;
  /** The content that a fixed copy gets. */
  content?: Content;
  /** Whether the member can choose live content. */
  live: boolean;
  alt: string;
  width: number | null;
  submit(answer: { live: boolean; alt: string; width: number | null }): void;
  cancel(): void;
}

export type Theme = 'system' | 'light' | 'dark';
export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error' | 'offline';

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
  action?: { label: string; run: () => void };
}

export interface PaintFormat {
  marks: readonly import('prosemirror-model').Mark[];
  para: Record<string, unknown>;
}

const PREFS_KEY = 'fp-docs-prefs';
const AUTO_REVISION_MS = 10 * 60 * 1000;
export const ZOOM_LEVELS = [0.5, 0.75, 0.9, 1, 1.25, 1.5, 2];

interface Prefs {
  theme: Theme;
  zoom: number | 'fit';
  showRuler: boolean;
  showOutline: boolean;
  showWordCount: boolean;
  spellcheck: boolean;
}

const defaultPrefs = (): Prefs =>
  ({ theme: 'system', zoom: 1, showRuler: true, showOutline: false, showWordCount: false, spellcheck: true });

function loadPrefs(settings?: DocumentServices['preferences']): Prefs {
  const defaults = defaultPrefs();
  if (settings) {
    for (const [key, value] of Object.entries(defaults)) {
      if (key !== 'zoom') Object.assign(defaults, { [key]: settings.read(key, value) });
    }
    const zoom = settings.read<string>('zoom', '1');
    defaults.zoom = zoom === 'fit' ? zoom : Number(zoom);
    return defaults;
  }
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
  } catch {
    return defaults;
  }
}

/** So many refusals in a row, over about three seconds, mean that access has ended. */
const REFUSALS = 3;

export class AppState {
  services: DocumentServices;

  editor: EditorController | null = $state.raw(null);
  /** Latest editor state; replaced on every transaction so derived UI updates. */
  ed: EditorState | null = $state.raw(null);
  layout: PaginationState = $state.raw({ decorations: null as never, pageCount: 1, pageStarts: [0] });

  docId = $state('');
  title = $state('Untitled document');
  createdAt = 0;
  saveStatus: SaveStatus = $state('saved');
  lastSavedAt = $state(0);
  externalChange = $state(false);
  loading = $state(true);

  theme: Theme = $state('system');
  /** What the "system" theme resolves to: the workspace theme when hosted, otherwise the browser's. */
  systemDark = $state(false);
  readonly dark = $derived(this.theme === 'system' ? this.systemDark : this.theme === 'dark');
  zoom: number | 'fit' = $state(1);
  effectiveZoom = $state(1);
  showRuler = $state(true);
  showOutline = $state(false);
  showWordCount = $state(false);
  spellcheck = $state(true);
  compact = $state(false);
  mode: 'editing' | 'viewing' | 'suggesting' = $state('editing');
  role: Role = $state('owner');

  rightPanel: null | 'comments' | 'history' | 'review' = $state(null);
  dialog: DialogState | null = $state(null);
  findOpen = $state(false);
  findReplace = $state(false);
  printPreview = $state(false);
  printing = $state(false);
  /** The browser's own Print menu cannot ask first, so its preview shows a notice on live content. */
  printNotice = $state(false);
  contextMenu: { x: number; y: number } | null = $state(null);
  paintFormat: PaintFormat | null = $state.raw(null);
  headerFooterEdit: { page: number; region: 'header' | 'footer' } | null = $state(null);

  comments: CommentThread[] = $state([]);
  activeComment: string | null = $state(null);
  draftComment: Pick<CommentThread,'id'|'quote'|'anchor'> | null = $state(null);
  /** Whether comment cards are shown beside the page (set by the canvas; false on narrow screens). */
  inlineComments = $state(true);

  /** The content of other applications in this document, and what is offered. Undefined while that is unknown. */
  readonly contents: ContentSources;
  contentProviders: readonly ContentProvider[] | undefined = $state.raw(undefined);

  /** Whether an application offers to rewrite text. Without one, nothing about AI is shown. */
  canRewrite = $state(false);
  /** An accepted text that the document did not take, and why. Shown once no other dialog is open. */
  rewritten: { text: string; reason: string } | null = $state.raw(null);
  /** How often a document was loaded, and how often access to one ended. */
  private loads = 0;
  private withdrawals = 0;

  toasts: Toast[] = $state([]);
  private toastSeq = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAutoRevision = 0;
  private unwatch: (() => void) | null = null;
  private connector: ReturnType<typeof createCollabConnector> | undefined;
  private collaborationFrozen = $state(false);
  /** The service runs another version of the document schema. Only a page reload loads the matching editor. */
  outdated = $state(false);
  /** The document that could not be loaded. The editor stays read-only until it is. */
  loadFailed = $state('');
  /** A document without a live connection is being loaded again. */
  reopening = $state(false);
  /** The member chose the saved revision. Drop the local draft once that revision is here. */
  private discardDraft = false;
  /** A stopped editor holds edits that were never sent. */
  unsent = $state(false);
  /** The member lost all access to the open document. Its content is gone from the page. What became of unsent edits. */
  withdrawn: '' | 'nothing unsent' | 'keeping' | 'kept' | 'lost' = $state('');
  private titlePending = false;
  private journal: LocalDraftJournal | undefined;
  /** Resolves when the journal of the document that was open before has written or dropped its draft. */
  private previousDraft: Promise<void> | undefined;
  private draftWarning = false;
  recoveredDraft: RecoveredDraft | undefined = $state.raw();
  private titleWrite: Promise<boolean> | undefined;
  private suppressDirty = false;

  constructor(services: DocumentServices) {
    this.services = services;
    this.contents = new ContentSources(services.content);
    this.contents.subscribe(() => { this.contentProviders = this.contents.offered; });
    void this.contents.find();
    void this.findRewriter();
    const prefs = loadPrefs(services.preferences);
    this.theme = prefs.theme;
    this.zoom = prefs.zoom;
    this.showRuler = prefs.showRuler;
    this.showOutline = prefs.showOutline;
    this.showWordCount = prefs.showWordCount;
    this.spellcheck = prefs.spellcheck;
  }

  savePrefs() {
    const p: Prefs = {
      theme: this.theme,
      zoom: this.zoom,
      showRuler: this.showRuler,
      showOutline: this.showOutline,
      showWordCount: this.showWordCount,
      spellcheck: this.spellcheck,
    };
    if (this.services.preferences) {
      const defaults = defaultPrefs();
      void this.services.preferences.save({ ...p, zoom: String(p.zoom) }, { ...defaults, zoom: String(defaults.zoom) });
      return;
    }
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(p));
    } catch {
      /* private mode */
    }
  }

  get readOnly() {
    return this.collaborationFrozen || this.mode === 'viewing' || this.printPreview || this.role === 'viewer' || this.role === 'commenter';
  }

  get canSeeHistory() {
    return !this.services.native || this.role === 'owner' || this.role === 'editor';
  }

  get canComment() {
    return !!this.services.comments && this.role !== 'viewer';
  }

  /* ----------------------------------------------------------- editor setup */

  attachEditor(mount: HTMLElement, plugins: import('prosemirror-state').Plugin[], onLayout: (l: PaginationState) => void) {
    const editor = new EditorController(mount, {
      doc: schema.node('doc', null, [schema.node('paragraph')]),
      plugins,
      editable: () => !this.readOnly,
      spellcheck: this.spellcheck,
      nativeImages: this.services.native,
      contents: this.contents,
      onContentAction: this.services.content && this.contentAction,
      reviewTransaction: (state, transaction) => {
        const reviewed = reviewTransaction(state, transaction, this.mode, this.services.user.id);
        if (!reviewed) this.toast(this.mode === 'suggesting' ? unsupportedSuggestion :
          'Accept or reject the pending change before replacing its text or structure.');
        return reviewed;
      },
      onTransaction: (tr, state) => this.onTransaction(tr, state),
      onLayout: (l) => {
        this.layout = l;
        onLayout(l);
      },
      onImageFiles: (files, pos) => void this.insertImageFiles(files, pos),
      onTooManyContents: (undoing) => this.toast(undoing ? 'Undo would bring back too many tables and pictures from other applications. Version history can have an earlier version with them.' :
        'Nothing was inserted. A document can have at most 50 tables and pictures from other applications.', 'error'),
      onPicturesLeft: (count) => this.toast(leftPictures(count), 'error'),
      onNotInserted: () => this.toast(NOT_INSERTED, 'error'),
      onRefused: this.services.native ? (reason, undoing) => this.toast(reason === 'size' ? undoing ?
        'This is too large to bring back in one step. Version history can have an earlier version with it.' :
        'This is too large to save, so the change was not made. Make it in smaller parts, or use smaller pictures.' :
        'Documents cannot save this change, so it was not made. Everything else is unchanged.', 'error') : undefined,
      onContextMenu: (e) => {
        this.contextMenu = { x: e.clientX, y: e.clientY };
      },
    });
    this.editor = editor;
    this.ed = editor.state;
    return editor;
  }

  private onTransaction(tr: Transaction, state: EditorState) {
    this.ed = state;
    if (this.connector) {
      if (this.connector.pending() && !this.collaborationFrozen && this.saveStatus !== 'offline') this.saveStatus='saving';
      if (tr.docChanged && this.connector.pending()) this.rememberDraft();
      if (tr.docChanged || tr.selectionSet) this.connector.changed();
    } else if (tr.docChanged && !this.suppressDirty) this.markDirty();
    if (tr.selectionSet || tr.docChanged) {
      const ids = commentIdsAt(state).filter((id) => this.comments.some((c) => c.id === id && !c.resolved));
      const next = ids[0] ?? (this.draftComment ? this.draftComment.id : null);
      if (tr.selectionSet && next !== this.activeComment && !tr.getMeta('fp-keep-active')) this.setActiveComment(next);
    }
  }

  /** Runs an editor command (no-op if there's no editor or the document is read-only). */
  run(cmd: import('prosemirror-state').Command, focus = true): boolean {
    if (!this.editor) return false;
    if (this.readOnly) {
      this.toast('This document is open for viewing only.');
      return false;
    }
    return this.editor.run(cmd, focus);
  }

  /* ----------------------------------------------------------------- toasts */

  toast(text: string, kind: Toast['kind'] = 'info', action?: Toast['action']) {
    const id = ++this.toastSeq;
    this.toasts = [...this.toasts, { id, text, kind, action }];
    setTimeout(() => this.dismissToast(id), action || text.length > 60 ? 8000 : 4000);
  }

  dismissToast(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  /* ---------------------------------------------------------- documents */

  private closed = false;
  /** Counts the documents that were opened or asked for. An earlier request must not replace a later one. */
  private opening = 0;

  /** The editor was removed from the page. */
  close() {
    this.closed = true;
    this.endPrint();
    void this.journal?.close();
  }

  async start() {
    const hash = new URLSearchParams(location.hash.slice(1));
    try {
      if (this.services.native) {
        if (this.services.initialDocument) await this.reopen(this.services.initialDocument);
        else this.services.libraryLocation?.();
        return;
      }
      if (hash.has('doc')) {
        if (await this.openDocument(hash.get('doc')!)) return;
      }
      if (hash.has('new')) return void (await this.newDocument(false));
      if (!this.services.native && hash.has('sample')) return void (await this.newFromSample());
      const docs = await this.services.documents.list();
      if (docs.length) await this.openDocument(docs[0].id);
      else if (this.services.native) await this.newDocument(false);
      else await this.newFromSample();
    } catch (e) {
      console.error(e);
      this.toast('Could not load documents from storage.', 'error');
    } finally {
      this.loading = false;
    }
  }

  private setHash(id: string) {
    if (this.services.documentLocation) {
      if (id !== this.services.initialDocument) this.services.documentLocation(id);
      return;
    }
    history.replaceState(null, '', `#doc=${encodeURIComponent(id)}`);
  }

  private async load(stored: StoredDocument, comments: CommentThread[]) {
    if (!this.editor) throw new Error('Editor not ready');
    this.unwatch?.();
    this.disconnectCollaboration();
    if (this.discardDraft && this.docId === stored.id) this.journal?.confirmed();
    this.discardDraft = false;
    if (this.docId !== stored.id) this.rewritten = null;
    this.docId = stored.id;
    this.loads++;
    this.titlePending = false;
    if (this.journal) this.previousDraft=this.journal.close();
    this.journal=undefined;
    // The page must be visible again before its layout is measured.
    if (this.withdrawn) flushSync(()=>{this.withdrawn='';});
    this.recoveredDraft=undefined;
    this.draftWarning=false;
    this.collaborationFrozen = false;
    this.loadFailed = '';
    this.unsent = false;
    this.title = stored.title;
    this.createdAt = stored.createdAt;
    this.comments = comments;
    this.draftComment = null;
    this.activeComment = null;
    this.externalChange = false;
    this.lastAutoRevision = 0;
    const authority=this.services.collaboration;
    const version=stored.collaborationVersion;
    if (authority && version !== undefined) {
      let refusals=0;
      this.connector=createCollabConnector(authority,stored.id,version,crypto.randomUUID(),{
        updated: (update,pending) => {
          refusals=0;
          const previouslyEditable=['owner','editor'].includes(this.role);
          if (update.role) this.role=update.role;
          if (previouslyEditable && !['owner','editor'].includes(this.role) && (pending || this.titlePending)) {
            this.recoverCollaboration('Editing permission was withdrawn. Download a copy to keep your unsent changes.');
            return;
          }
          if (update.revision !== undefined) this.services.documents.observeRevision?.(stored.id,update.revision);
          if (update.title !== undefined && !this.titlePending) this.title=update.title;
          if (!this.collaborationFrozen) {
            this.saveStatus=pending || this.titlePending ? 'saving' : 'saved';
            if (!pending && !this.titlePending) this.journal?.confirmed();
            if (update.role && ['owner','editor'].includes(update.role)) this.startDraftJournal(stored);
            else if (update.role) this.recoveredDraft=undefined;
            if (this.titlePending && !this.titleWrite && !this.saveTimer) {
              this.saveTimer=setTimeout(() => void this.save(),250);
            }
          }
        },
        failed: (error,pending) => {
          if (isOutdated(error)) {
            this.outdated=true;
            const unsent=pending || this.titlePending;
            this.recoverCollaboration('Documents was updated while this page was open. ' + (unsent
              ? 'Download a copy to keep your unsent changes, then reload the page.' : 'Reload the page to continue editing.'), unsent);
            return;
          }
          refusals=isRefused(error) ? refusals+1 : 0;
          // A disturbance can end in one refusal. The connection asks again, each time with a new proof.
          if (refusals===REFUSALS) return void this.withdraw(pending || this.titlePending);
          const status=error && typeof error==='object' && 'status' in error ? error.status : undefined;
          if (status===401) {
            if (pending || this.titlePending) this.recoverCollaboration('You no longer have access to this document. Download a copy to keep your unsent changes.');
            else this.services.libraryLocation?.();
          } else if (status===409 || status===400 || status===413) {
            if (pending || this.titlePending) this.recoverCollaboration('These edits could not be reconciled. Download a copy or reopen the saved document.');
            else void this.reopen(stored.id);
          } else {
            this.saveStatus='offline';
          }
        },
      });
    }
    this.suppressDirty = true;
    void this.findRewriter();
    this.editor.setDocument(docFromJSON(stored.content),this.connector ? [this.connector.plugin,this.connector.presencePlugin] : []);
    this.suppressDirty = false;
    this.refreshHighlights();
    this.saveStatus = 'saved';
    this.lastSavedAt = stored.updatedAt;
    this.setHash(stored.id);
    if (!this.services.native) document.title = `${stored.title} – Documents`;
    this.role = this.services.sharing ? await this.services.sharing.roleOf(stored.id, this.services.user) : stored.accessRole ?? 'owner';
    if (this.role === 'viewer' || this.role === 'commenter') this.mode = 'viewing';
    else if (this.connector && this.mode === 'viewing') this.mode = 'editing';
    this.editor.refresh();
    this.unwatch =
      this.services.documents.watch?.(stored.id, (doc) => {
        if (doc.updatedAt > this.lastSavedAt + 5) this.externalChange = true;
      }) ?? null;
    const sel = TextSelection.atStart(this.editor.state.doc);
    this.editor.view.dispatch(this.editor.state.tr.setSelection(sel));
    if (['owner','editor'].includes(this.role)) this.startDraftJournal(stored);
    this.connector?.start(this.editor.view);
    this.opening++;
    this.reopening = false;
  }

  private startDraftJournal(stored:StoredDocument) {
    if (this.journal || !this.services.localDraft) return;
    const journal=this.services.localDraft(stored.id,failed=>{
      const known=this.draftWarning;
      this.draftWarning=failed;
      if (!failed || known || this.closed || this.withdrawn) return;
      this.toast('This browser could not retain a recovery draft. Keep this tab open or download a copy.','error');
    });
    this.journal=journal;
    void this.nextDraft(journal,stored);
  }

  /** Offers the newest local draft that was not offered yet, if it differs from the stored document. */
  private async nextDraft(journal:LocalDraftJournal,stored?:StoredDocument) {
    try {
      // A draft that was just discarded must be gone before the search.
      await this.previousDraft;
      const draft=await journal.recovery();
      if (this.journal!==journal || !draft || !['owner','editor'].includes(this.role)) return;
      if (stored && draft.title===stored.title && JSON.stringify(draft.content)===JSON.stringify(stored.content)) {
        await draft.discard();
        await this.nextDraft(journal,stored);
      } else {
        this.recoveredDraft=draft;
        this.offerDraftRecovery();
      }
    } catch {
      if (this.journal===journal && !this.closed) this.toast('This browser could not check for unsent edits from an earlier visit. Reopen the document to try again.','error');
    }
  }

  private rememberDraft() {
    const doc=this.editor?.state.doc;
    const title=this.title;
    if (doc) this.journal?.remember(()=>({title,content:docToJSON(doc)}));
  }

  offerDraftRecovery() {
    if (!this.recoveredDraft) return;
    this.dialog={kind:'confirm',data:{
      title:'Recover unsent edits?',
      message:'This browser retained a draft after the editor closed. Open it as a private copy to keep the saved document and its shared history intact.',
      confirm:'Open recovered copy',
      onConfirm:()=>void this.recoverDraftCopy(),
      alternative:{label:'Download draft',run:()=>void this.downloadRecoveredDraft()},
    }};
  }

  private async recoverDraftCopy(confirmed=false) {
    const draft=this.recoveredDraft;
    if (!draft || !['owner','editor'].includes(this.role) || !await this.flushSave()) return;
    try {
      const {content,many}=withinLimit(draft.content);
      if (many && !confirmed) {
        this.dialog={kind:'confirm',data:{
          title:'Open with fewer inserted elements?',
          message:TOO_MANY_CONTENTS+' The draft is then removed from this browser. Download it to keep everything.',
          confirm:'Open recovered copy',
          onConfirm:()=>void this.recoverDraftCopy(true),
          alternative:{label:'Download draft',run:()=>void this.downloadRecoveredDraft()},
        }};
        return;
      }
      await this.journal?.authorizeRecovery();
      const stored=createStoredDocument('Recovered document',attributeImportedReview(content,this.services.user.id));
      const title=[...draft.title].slice(0,56).join('').trim();
      if (title) stored.title='Recovered: '+title;
      const id=await this.services.documents.save(stored);
      if (!id) throw new Error('No recovered document ID');
      await draft.discard();
      this.recoveredDraft=undefined;
      this.services.documentLocation?.(id);
    } catch (error) {
      this.toast(explained(error,'The recovered copy could not be saved. The local draft is still available.'),'error');
    }
  }

  disconnectCollaboration() {
    this.connector?.stop();
    this.connector=undefined;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer=null;
  }

  private recoverCollaboration(message:string, unsent=true) {
    this.connector?.stop();
    this.collaborationFrozen=true;
    this.unsent=unsent;
    this.saveStatus=unsent ? 'error' : 'saved';
    this.externalChange=true;
    this.toast(message,'error',unsent ? {label:'Download a copy',run:()=>this.downloadCopy()} : undefined);
  }

  /**
   * The document is no longer for this member, so its content leaves the page, also as a download. Unsent edits stay in the
   * encrypted draft. Its key needs access, so they are offered again only when access returns.
   */
  private async withdraw(unsent:boolean) {
    const journal=this.journal;
    this.withdrawn=unsent ? 'keeping' : 'nothing unsent';
    this.withdrawals++;
    this.disconnectCollaboration();
    this.collaborationFrozen=true;
    this.opening++;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer=null;
    this.unwatch?.();
    this.unwatch=null;
    this.journal=undefined;
    this.previousDraft=journal?.close();
    this.recoveredDraft=undefined;
    this.titlePending=this.unsent=this.externalChange=this.printPreview=this.findOpen=this.reopening=false;
    this.saveStatus='saved';
    this.loadFailed='';
    this.title='';
    this.comments=[];
    this.draftComment=null;
    this.activeComment=null;
    this.dialog=null;
    this.rewritten=null;
    this.contextMenu=null;
    this.rightPanel=null;
    this.toasts=[];
    this.suppressDirty=true;
    this.editor?.setDocument(schema.node('doc',null,[schema.node('paragraph')]),[]);
    this.suppressDirty=false;
    this.ed=this.editor?.state ?? null;
    await this.previousDraft;
    if (this.withdrawn==='keeping') this.withdrawn=journal && !this.draftWarning ? 'kept' : 'lost';
  }

  downloadCopy() {
    const format=this.services.formats.find(candidate=>candidate.id==='fpdoc');
    if (format) void this.exportAs(format);
  }

  get hasUnsavedEdits() {
    return ['unsaved','saving','error'].includes(this.saveStatus) || this.unsent || this.titlePending || !!this.connector?.pending();
  }

  /**
   * Load a document that has no live connection. Without one, edits could not be saved or would replace the shared document.
   * Resolves after the first answer. While the service is away the document loads by itself once it is back, and the
   * member can try again sooner. Unsent text stays until the member asks for the saved revision again.
   */
  async reopen(id:string) {
    const turn=++this.opening;
    const wanted=()=>!this.closed && turn===this.opening;
    this.loadFailed='';
    this.reopening=true;
    const attempt=async()=>{
      this.disconnectCollaboration();
      this.collaborationFrozen=true;
      this.saveStatus='saved';
      try {
        if (!await this.openDocument(id,wanted) && wanted() && !this.withdrawn) this.services.libraryLocation?.();
      } catch (error) {
        if (wanted()) {
          console.error(error);
          this.collaborationFrozen=true;
          this.loadFailed=id;
        }
        throw error;
      } finally {
        if (wanted()) this.reopening=false;
      }
    };
    const first=attempt();
    let started:Promise<void> | undefined=first;
    void untilAvailable(()=>{
      const current=started ?? attempt();
      started=undefined;
      return current;
    },()=>wanted() && !this.unsent).catch(()=>{});
    await first.catch(()=>{});
  }

  /** Returns false without a change when the answer is no longer `wanted`. */
  async openDocument(id: string, wanted: () => boolean = () => true): Promise<boolean> {
    if (!await this.flushSave()) return false;
    const stored = await this.services.documents.load(id);
    if (!wanted()) return false;
    if (!stored) {
      this.toast('That document could not be found.', 'error');
      return false;
    }
    const comments = (await this.services.comments?.list(id).catch(() => [])) ?? [];
    if (!wanted()) return false;
    await this.load(stored, comments);
    return true;
  }

  async reloadFromStorage() {
    if (this.outdated) return location.reload();
    if (!this.docId) return;
    if (this.saveStatus === 'error') {
      this.dialog = { kind: 'confirm', data: {
        title: 'Open the saved revision?',
        message: 'Unsaved edits in this window will be discarded. Download a copy first to keep them.',
        confirm: 'Open saved revision',
        danger: true,
        onConfirm: async () => {
          this.services.documents.discardPending?.(this.docId);
          this.discardDraft=true;
          await this.reopen(this.docId);
        },
      } };
      return;
    }
    await this.openDocument(this.docId);
  }

  async returnToLibrary() {
    if (await this.flushSave()) this.services.libraryLocation?.();
  }

  async newDocument(focus = true) {
    if (!await this.flushSave()) return;
    let page: PageSetup | undefined;
    try {
      const raw = this.services.native ? null : localStorage.getItem('fp-default-page');
      if (raw) page = JSON.parse(raw) as PageSetup;
    } catch {
      /* ignore */
    }
    const stored = createStoredDocument('Untitled document', page ? docToJSON(emptyDoc(page)) : undefined);
    try {
      stored.id = await this.services.documents.save(stored, undefined, this.services.native) ?? stored.id;
    } catch (error) {
      if (!this.docId) throw error;
      return this.toast(explained(error, 'The document could not be created. Try again.'), 'error');
    }
    const created = this.services.native ? await this.services.documents.load(stored.id) : stored;
    if (!created) throw new Error('Could not load the new document.');
    await this.load(created, []);
    if (focus) this.editor?.focus();
  }

  async newFromSample() {
    if (!await this.flushSave()) return;
    const sample = sampleReport();
    const stored = createStoredDocument(sample.title, sample.content);
    stored.id = await this.services.documents.save(stored) ?? stored.id;
    for (const c of sample.comments) await this.services.comments?.saveThread(stored.id, c);
    await this.load(stored, sample.comments);
  }

  async makeCopy() {
    if (!this.editor) return;
    if (!await this.flushSave()) return;
    const copy = createStoredDocument(`Copy of ${this.title}`, docToJSON(this.editor.state.doc));
    try {
      copy.id = await this.services.documents.save(copy) ?? copy.id;
    } catch (error) {
      return this.toast(explained(error, 'The copy could not be created. Try again.'), 'error');
    }
    if (!this.services.native) for (const c of this.comments) await this.services.comments?.saveThread(copy.id, c);
    await this.load(copy, this.services.native ? [] : this.comments.map((c) => ({ ...c })));
    this.toast('Copy created and opened.');
  }

  async deleteDocument() {
    const id = this.docId;
    const title = this.title;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      await this.services.documents.remove(id);
    } catch (error) {
      this.saveStatus = 'error';
      if (error instanceof DocumentConflict) this.externalChange = true;
      this.toast(error instanceof DocumentConflict ? error.message : 'The document could not be deleted.', 'error');
      return;
    }
    this.saveStatus = 'saved';
    if (this.services.libraryLocation) {
      this.services.libraryLocation();
      return;
    }
    const docs = await this.services.documents.list();
    if (docs.length) await this.openDocument(docs[0].id);
    else await this.newDocument(false);
    this.toast(`“${title}” was deleted.`);
  }

  rename(title: string) {
    const t = title.trim() || 'Untitled document';
    if (t === this.title) return;
    this.title = t;
    if (this.connector) { this.titlePending=true; this.rememberDraft(); }
    if (!this.services.native) document.title = `${t} – Documents`;
    this.markDirty();
  }

  markDirty() {
    if (!this.docId) return;
    this.saveStatus = 'unsaved';
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 800);
  }

  private async saveSharedTitle() {
    const connector=this.connector;
    if (!connector) return false;
    if (!await connector.sync(true) || this.collaborationFrozen || this.connector!==connector) return false;
    if (!this.titlePending) return true;
    const title=this.title;
    try {
      await this.services.documents.rename?.(this.docId,title);
      // The connection ended meanwhile and no longer knows of unsent edits. Their draft must stay.
      if (this.collaborationFrozen || this.connector!==connector) return false;
      if (title===this.title) this.titlePending=false;
      if (!this.titlePending && !connector.pending()) this.journal?.confirmed();
      this.saveStatus=this.titlePending || connector.pending() ? 'saving' : 'saved';
      return !this.titlePending;
    } catch (error) {
      if (this.collaborationFrozen || this.connector!==connector) return false;
      const status=error && typeof error==='object' && 'status' in error ? error.status : undefined;
      // The connection finds out whether the member may still read the document.
      if (typeof status === 'number' && !isRefused(error) && status<500 && status!==429) {
        this.recoverCollaboration('The document name could not be saved. Reopen the saved document or download your draft.');
      } else {
        this.saveStatus='offline';
      }
      return false;
    }
  }

  async flushSave() {
    if (this.connector) {
      if (this.collaborationFrozen) return false;
      if (this.titlePending || this.titleWrite) return this.save();
      const connector=this.connector;
      if (connector.pending()) await connector.sync(true);
      return !connector.pending() && !this.collaborationFrozen;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      return this.save();
    }
    return this.saveStatus !== 'error';
  }

  async save(): Promise<boolean> {
    if (!this.editor || !this.docId || (this.collaborationFrozen && !this.connector)) return false;
    this.saveTimer = null;
    if (this.connector) {
      if (this.collaborationFrozen) return false;
      if (this.titleWrite) return this.titleWrite;
      this.titleWrite=this.saveSharedTitle().finally(()=>{this.titleWrite=undefined;});
      return this.titleWrite;
    }
    this.saveStatus = 'saving';
    const content = docToJSON(this.editor.state.doc);
    const stored: StoredDocument = {
      formatVersion: 1,
      id: this.docId,
      title: this.title,
      content,
      createdAt: this.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    try {
      await this.services.documents.save(stored);
      this.lastSavedAt = stored.updatedAt;
      if (this.saveStatus === 'saving') this.saveStatus = 'saved';
      if (Date.now() - this.lastAutoRevision > AUTO_REVISION_MS) {
        this.lastAutoRevision = Date.now();
        await this.services.revisions.create?.(this.docId, { title: this.title, content, auto: true, author: this.services.user });
      }
      return true;
    } catch (e) {
      console.error(e);
      this.saveStatus = 'error';
      if (e instanceof DocumentConflict) {
        this.externalChange = true;
        this.toast(e.message, 'error', {
          label: 'Download a copy',
          run: () => {
            const format = this.services.formats.find(candidate => candidate.id === 'fpdoc');
            if (format) void this.exportAs(format);
          },
        });
        return false;
      }
      this.toast('Saving failed. Your changes are kept in this window; try again or download a copy.', 'error', {
        label: 'Retry',
        run: () => void this.save(),
      });
      return false;
    }
  }

  async nameCurrentVersion(name: string) {
    if (!this.editor) return;
    await this.flushSave();
    await this.services.revisions.create?.(this.docId, { title: this.title, content: docToJSON(this.editor.state.doc), name, auto: false, author: this.services.user });
    this.toast(`Version “${name}” saved.`);
  }

  async restoreRevision(revisionId: string) {
    if (this.readOnly || !await this.flushSave()) return;
    const rev = await this.services.revisions.get(revisionId);
    if (!rev) this.toast('This version has changed meanwhile. Open the version history again.', 'error');
    if (!rev || !this.editor) return;
    // Keep a snapshot of the current state first so restoring is reversible from history too.
    await this.services.revisions.create?.(this.docId, {
      title: this.title,
      content: docToJSON(this.editor.state.doc),
      name: undefined,
      auto: true,
      author: this.services.user,
    });
    const before = this.editor.state.doc;
    const earlier = docFromJSON(rev.content);
    const restore = replaceDocument(earlier);
    this.editor.run((state, dispatch, view) => restore(state, dispatch && (tr => dispatch(allowReviewDecision(tr))), view));
    // An edit that cannot be stored was not made, and the member was told.
    if (this.editor.state.doc === before && !before.eq(earlier)) return;
    this.rename(rev.title);
    if (this.services.native && !await this.flushSave()) return;
    this.toast('Version restored. Use Undo to go back.');
  }

  /* -------------------------------------------------------- import/export */

  private async downloadRecoveredDraft() {
    const draft=this.recoveredDraft;
    const format=this.services.formats.find(item=>item.id==='fpdoc');
    if (!draft || !format?.export || !this.journal) return;
    try {
      await this.journal.authorizeRecovery();
      this.download(await format.export({title:draft.title,doc:docFromJSON(draft.content, Infinity),comments:[]}),draft.title,format.extension);
      // The draft stays in the browser, because the download can still be cancelled.
      void this.nextDraft(this.journal);
    } catch {
      this.toast('The recovery draft could not be downloaded. Check your access and try again.','error');
    }
  }

  async exportAs(format: DocumentFormat) {
    if (!this.editor || !format.export) return;
    if (format.id === 'docx' && this.reviewChanges.some(entry=>entry.ranges[0].scope==='row') &&
      !window.confirm('LibreOffice Writer may discard pending table row decisions when saving this Word document. Keep a FuzzyPeanut copy for review. Download DOCX anyway?')) return;
    if (format.id === 'odt' && this.reviewChanges.some(entry=>entry.change.kind==='formatting' || entry.ranges[0].scope==='row') &&
      !window.confirm('OpenDocument has no standard form for some pending decisions. Other editors may discard table row, page setup and formatting decisions when saving this document. Keep a FuzzyPeanut copy to retain the option to reject changes. Download ODT anyway?')) return;
    if (format.id === 'odt' && this.comments.some(thread=>thread.replies.length) &&
      !window.confirm('Some Office clients flatten replies into separate comments when converting ODT to DOCX. Download ODT anyway?')) return;
    if (this.reviewChanges.length && !['fpdoc','docx','odt'].includes(format.id)) {
      this.toast('This format cannot preserve tracked changes. Use DOCX, ODT or a FuzzyPeanut document.', 'error');
      return;
    }
    if (format.id !== 'fpdoc' && !this.confirmLiveContent()) return;
    try {
      const doc = format.id === 'fpdoc' ? this.editor.state.doc : await this.plainDocument();
      const blob = await format.export({ title: this.title, doc, comments: this.comments });
      this.download(blob,this.title,format.extension);
    } catch (error) {
      this.toast(error instanceof Error ? error.message : 'The document could not be exported.', 'error');
    }
  }

  private download(blob:Blob,title:string,extension:string) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'document'}.${extension}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  /** True while a file converts. A second import would compete with it for the editor. */
  importing = $state(false);

  async importFile(file: File) {
    if (this.importing) return;
    this.importing = true;
    try {
      await this.convertFile(file);
    } finally {
      this.importing = false;
    }
  }

  private async convertFile(file: File) {
    const unsaved = 'Import stopped because the open document could not be saved. Your file is unchanged.';
    if (!await this.flushSave()) return this.toast(unsaved, 'error');
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const format =
      this.services.formats.find((f) => f.import && (f.extension === ext || f.accept?.includes(`.${ext}`))) ??
      this.services.formats.find((f) => f.import && (f.mimeType === file.type || f.accept?.includes(file.type)));
    if (!format?.import) {
      this.toast(`Can't import “${file.name}”: unsupported file type.`, 'error');
      return;
    }
    const keepOriginal = ['docx','odt'].includes(format.id) ? {label:'Download original',run:()=>downloadOriginal(file)} : undefined;
    try {
      const result = await format.import(file, file.name);
      if (this.services.native) {
        const { content, warnings } = await storedImport(result.content, result.comments, result.warnings);
        result.content = content;
        result.warnings = warnings;
      }
      // The open document stays editable during a long conversion.
      if (!await this.flushSave()) return this.toast(unsaved, 'error', keepOriginal);
      if (result.warnings?.length && !window.confirm(result.warnings.join("\n") + "\n\nContinue importing?")) {
        if (keepOriginal) this.toast('Import canceled. Your original file is still available.', 'info', keepOriginal);
        return;
      }
      const stored = createStoredDocument(result.title ?? file.name, attributeImportedReview(result.content, this.services.user.id));
      if (result.comments?.length && (!this.services.comments || (this.services.native && !['docx','odt'].includes(format.id))))
        throw new Error('Comments in this format cannot be imported.');
      docFromJSON(stored.content); // validate
      stored.id = await this.services.documents.save(stored, this.services.native ? result.comments : undefined) ?? stored.id;
      if (this.services.native) {
        if (!await this.openDocument(stored.id)) return;
      } else {
        const comments = (result.comments ?? []).map(comment => comment.authorId ? comment :
          {...comment, authorId: this.services.user.id, authorName: this.services.user.name, createdAt: Date.now()});
        for (const comment of comments) await this.services.comments?.saveThread(stored.id, comment);
        await this.load(stored, comments);
      }
      if (this.reviewChanges.length) this.rightPanel = 'review';
      this.toast(`Imported “${file.name}”.`, 'info', result.warnings?.length ? keepOriginal : undefined);
    } catch (e) {
      this.toast(isTimeout(e) ? IMPORT_TIMEOUT : `Import failed: ${explained(e, (e as Error).message)}`, 'error', keepOriginal);
    }
  }

  /* ------------------------------------------------------------- images */

  async insertImageFiles(files: File[], pos: number | null) {
    const place = this.editor?.reserve(pos);
    try {
      for (const file of files) {
        if (file.size > 15 * 1024 * 1024) {
          this.toast(`“${file.name}” is larger than 15 MB.`, 'error');
          continue;
        }
        const alt = file.name.replace(/\.[^.]+$/, '');
        if (this.services.native) {
          const image = await storedPicture(file);
          if (!image) this.toast('The picture could not be read. ' + PICTURE_LIMITS, 'error');
          // The page stays usable meanwhile. A picture must not go into another document.
          else if (!place?.insert(() => this.placeImage(image.src, alt, image.width, image.height, null))) return this.toast(NOT_INSERTED, 'error');
          continue;
        }
        const src = await new Promise<string>((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result as string);
          r.onerror = () => reject(r.error);
          r.readAsDataURL(file);
        });
        await this.insertImageSrc(src, alt, pos);
      }
    } finally {
      place?.release();
    }
  }

  async insertImageSrc(src: string, alt = '', pos: number | null = null) {
    if (!this.editor) return;
    if (!imageSourceAllowed(src)) {
      this.toast('Upload an image from your device.', 'error');
      return;
    }
    const size = await new Promise<{ w: number; h: number } | null>((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = src;
    });
    if (!size) {
      this.toast('That image could not be loaded. Check the address or file.', 'error');
      return;
    }
    this.placeImage(src, alt, size.w, size.h, pos);
  }

  private placeImage(src: string, alt: string, w: number, h: number, pos: number | null) {
    if (!this.editor) return;
    const max = pageGeometry(this.editor.state.doc.attrs.page as PageSetup).contentWidth;
    if (w > max) {
      h = Math.round((h * max) / w);
      w = Math.round(max);
    }
    if (pos != null) {
      const tr = this.editor.state.tr.setSelection(TextSelection.near(this.editor.state.doc.resolve(pos)));
      this.editor.view.dispatch(tr);
    }
    this.run(insertImage({ src, alt, width: w || null, height: h || null }));
  }

  /* ------------------------------------------ content of other applications */

  readonly contentAction: ContentAction = (action, element) => void (action === 'open' ? this.openSource(element) : this.refreshContent(false, element));

  /** Returns to the text when a menu item, the picker or a dialog that had the focus is gone. */
  refocus() {
    void tick().then(() => {
      if (!document.activeElement || document.activeElement === document.body) this.editor?.focus();
    });
  }

  private askContent(request: ContentRequest) {
    this.dialog = { kind: 'content', data: { request } };
  }

  async insertFrom(provider: ContentProvider) {
    const { editor } = this;
    const host = this.services.content;
    if (!editor || !host || this.readOnly) return;
    const place = editor.hold();
    const stop = (text?: string) => {
      place();
      if (text) this.toast(text, 'error');
      this.refocus();
    };
    let choice: Awaited<ReturnType<typeof host.pick>>;
    try {
      choice = await host.pick(provider.pluginId);
    } catch {
      return stop(`${provider.name} could not be opened. Try again.`);
    }
    if (!choice) return stop();
    const { reference, live } = choice;
    const content = await this.contents.read({ provider: provider.pluginId, reference });
    if (!isContent(content)) return stop('Nothing was inserted. ' + problemText(content));
    // A tall picture still fits on a page.
    const page = pageGeometry(editor.state.doc.attrs.page as PageSetup);
    const size = content.kind === 'picture' ? content.picture : undefined;
    const natural = size && size.width / size.scale;
    const most = size && Math.min(page.contentWidth, ((page.contentHeight - 40) * size.width) / size.height);
    this.askContent({
      mode: 'insert', source: provider.name, content, live, alt: content.alt, width: natural && most && natural > most ? Math.max(40, Math.floor(most)) : null,
      cancel: () => stop(),
      submit: ({ live, alt, width }) => {
        const at = place();
        if (!at) {
          this.refocus();
          return this.toast('Nothing was inserted, because the document can no longer be changed here.', 'error');
        }
        const element = { interface: 'fp.content.provider', major: 1, provider: provider.pluginId, source: provider.name, reference, alt, width } as const;
        const attrs: InsertedContent = live ? { ...element, live, name: null, takenAt: null, outdated: false, table: null, picture: null } : { ...element, ...fixedCopy(content) };
        if (!this.run(insertContent(attrs, at))) this.toast('Nothing was inserted. A document can have at most 50 tables and pictures from other applications.', 'error');
      },
    });
  }

  /** Changes the selected element after the member has answered. Others can edit in the meantime. */
  private changeContent(mode: 'refresh' | 'fix' | 'edit', element: InsertedContent, content?: Content) {
    const { editor } = this;
    if (!editor) return;
    const place = editor.hold();
    this.askContent({
      mode, source: element.source, content, live: false, alt: element.alt, width: element.width,
      cancel: () => { place(); this.refocus(); },
      submit: ({ alt, width }) => {
        const at = place()?.from;
        const attrs = { ...element, alt, width, ...(content && fixedCopy(content)) };
        const changed = at !== undefined && this.run(setContent(at, element.reference, attrs));
        this.refocus();
        if (!changed) this.toast('Nothing was changed, because the content is no longer there.', 'error');
        else if (mode !== 'edit') this.toast(mode === 'refresh' ? 'Content refreshed.' : 'A fixed copy was stored.');
      },
    });
  }

  editContent() {
    const element = this.ed && selectedContent(this.ed)?.element;
    if (element && !this.readOnly) this.changeContent('edit', element);
  }

  /** Reads the selected content again. A fixed copy changes only after the member has seen who can read it. */
  async refreshContent(fix = false, element = this.ed && selectedContent(this.ed)?.element) {
    if (!element) return;
    this.refocus();
    if (element.live && !fix) {
      const reading = await this.contents.refresh(element);
      return this.toast(isContent(reading) ? 'Content refreshed.' : problemText(reading), isContent(reading) ? 'info' : 'error');
    }
    if (this.readOnly) return;
    const content = await this.contents.read(element);
    if (!isContent(content)) return this.toast('The content was not refreshed. ' + problemText(content), 'error');
    // Another element can be selected by now.
    if (this.ed && selectedContent(this.ed)?.element === element) this.changeContent(fix ? 'fix' : 'refresh', element, content);
  }

  async openSource(element = this.ed && selectedContent(this.ed)?.element) {
    if (!element || !this.services.content || !await this.flushSave()) return;
    try {
      if (!await this.services.content.open(element.provider, element.reference)) this.toast('The source is not available.', 'error');
    } catch {
      // Saving took so long that the browser no longer counts the click.
      this.toast('Everything is saved. Open the source again.', 'info', { label: 'Open', run: () => void this.openSource(element) });
    }
  }

  /* ------------------------------------------------------------ rewriting */

  /** Asks again whether text can be rewritten. If that fails, the last answer stays. */
  async findRewriter() {
    try {
      this.canRewrite = await this.services.rewriter?.available() ?? false;
    } catch {
      /* offline */
    }
  }

  /** Hands the selected text to the AI application's window and replaces it with the text that the member accepts there. */
  async rewrite() {
    const { editor } = this;
    const host = this.services.rewriter;
    if (!editor || !host || this.readOnly) return;
    const passage = selectedPassage(editor.state);
    if (typeof passage === 'string') return this.toast(passage);
    const { docId, loads, withdrawals } = this;
    const place = editor.holdPassage(passage.from, passage.to);
    let answer: string | null;
    try {
      answer = await host.rewrite(passage.text);
    } catch {
      place();
      this.toast('The text could not be rewritten. Nothing was changed.', 'error');
      void this.findRewriter();
      return this.refocus();
    }
    const at = place();
    const text = passageText(answer ?? '');
    if (this.closed || this.withdrawn) return;
    if (!text || text === passage.text) return this.refocus();
    // The text comes from its document. It is not shown beside another one, or after access has ended, even if access is back.
    if (docId !== this.docId || withdrawals !== this.withdrawals)
      return this.toast('The text was not replaced, because ' + (docId === this.docId ? 'access to the document had ended in the meantime.' : 'another document is open now.'), 'error');
    if (at) {
      // An edit can still be refused, for example because the document would be too large.
      const { doc } = editor.state;
      this.run(replacePassage(at.from, at.to, text));
      if (editor.state.doc !== doc) {
        if (passage.mixed && this.mode !== 'suggesting') this.toast('Formatting inside the replaced text was removed. Undo restores it.');
        return;
      }
    }
    this.rewritten = { text, reason: this.readOnly ? 'You can no longer edit this document.' : at ? 'Documents could not make this change.' :
      loads !== this.loads ? 'The document was loaded again in the meantime.' : 'Somebody changed the passage in the meantime.' };
  }

  private liveContent(): InsertedContent[] {
    const live: InsertedContent[] = [];
    this.editor?.state.doc.descendants((node) => { if (node.type.name === CONTENT_NODE && node.attrs.live) live.push(node.attrs as InsertedContent); });
    return live;
  }

  /** A file or a print shows live content as this member sees it now, to everybody who gets it. */
  private confirmLiveContent(): boolean {
    return !this.liveContent().length ||
      window.confirm('This document has live content of other applications. The result contains it as you see it now, and everybody who gets the result can read it. Continue?');
  }

  private contentLoading(): boolean {
    const loading = this.liveContent().some((element) => this.contents.reading(element) === 'LOADING');
    if (loading) this.toast('Some content is still loading. Try again when it is visible.', 'error');
    return loading;
  }

  /** The document for a file of another program. */
  private async plainDocument(): Promise<PMNode> {
    const readings = new Map<string, Reading>();
    const key = (element: InsertedContent) => element.provider + ' ' + element.reference;
    const live = new Map(this.liveContent().map((element) => [key(element), element]));
    await Promise.all([...live].map(async ([id, element]) => { readings.set(id, await this.contents.refresh(element)); }));
    const { doc } = this.editor!.state;
    return withoutContent(doc, pageGeometry(doc.attrs.page as PageSetup).contentWidth, (element) => {
      const reading = readings.get(key(element)) ?? 'FAILED';
      return isContent(reading) ? reading : readingText(element.source, reading);
    });
  }

  /* ----------------------------------------------------------- clipboard */

  clipboard(action: 'cut' | 'copy') {
    if (!this.editor) return;
    if (action === 'cut' && this.readOnly) return;
    this.editor.focus();
    const ok = document.execCommand(action);
    if (!ok) this.toast(`Use ${isMac() ? '⌘' : 'Ctrl+'}${action === 'cut' ? 'X' : 'C'} to ${action}: the browser blocked this menu action.`);
  }

  async paste(plain: boolean) {
    if (!this.editor || this.readOnly) return;
    const view = this.editor.view;
    try {
      if (!plain && navigator.clipboard && 'read' in navigator.clipboard) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const image = item.types.find((t) => t.startsWith('image/'));
          if (item.types.includes('text/html')) {
            this.editor.view.pasteHTML(await (await item.getType('text/html')).text());
            return;
          }
          if (image) {
            const blob = await item.getType(image);
            await this.insertImageFiles([new File([blob], 'Pasted image', { type: image })], null);
            return;
          }
        }
      }
      const text = await navigator.clipboard.readText();
      view.focus();
      view.pasteText(text);
    } catch {
      this.toast(`Use ${isMac() ? '⌘' : 'Ctrl+'}${plain ? 'Shift+' : ''}V to paste: the browser blocked clipboard access from the menu.`);
    }
  }

  /* -------------------------------------------------------- paint format */

  capturePaintFormat() {
    if (!this.ed) return;
    if (this.paintFormat) {
      this.paintFormat = null;
      return;
    }
    const from$ = this.ed.selection.$from;
    const marks = (this.ed.storedMarks || from$.marks()).filter((m) => m.type.name !== 'link' && m.type.name !== 'comment');
    const a = from$.parent.attrs;
    this.paintFormat = {
      marks,
      para: { style: a.style, align: a.align, indent: a.indent, firstIndent: a.firstIndent, rightIndent: a.rightIndent, lineHeight: a.lineHeight, spaceBefore: a.spaceBefore, spaceAfter: a.spaceAfter },
    };
  }

  applyPaintFormat() {
    const pf = this.paintFormat;
    if (!pf || !this.editor) return;
    this.paintFormat = null;
    const state = this.editor.state;
    const { from, to, empty } = state.selection;
    const tr = state.tr;
    if (!empty) {
      for (const name of Object.keys(schema.marks)) if (name !== 'link' && name !== 'comment') tr.removeMark(from, to, schema.marks[name]);
      for (const m of pf.marks) tr.addMark(from, to, m);
    }
    this.editor.view.dispatch(tr);
    this.run(setParagraphAttrs(pf.para as never));
  }

  /* ------------------------------------------------------------- comments */

  refreshHighlights() {
    const open = new Set(this.comments.filter((c) => !c.resolved).map((c) => c.id));
    if (this.draftComment) open.add(this.draftComment.id);
    const anchored = this.comments.filter(thread => thread.anchor);
    if (this.draftComment?.anchor) anchored.push(this.draftComment as CommentThread);
    this.editor?.run(setCommentHighlights(open, this.activeComment, anchored), false);
  }

  setActiveComment(id: string | null) {
    this.activeComment = id;
    this.refreshHighlights();
  }

  startComment() {
    if (!this.editor || !this.canComment) return;
    let state = this.editor.state;
    if (state.selection.empty) {
      // Comment on the word at the cursor.
      const from$ = state.selection.$from;
      const text = from$.parent.textContent;
      const off = from$.parentOffset;
      let s = off;
      let e = off;
      while (s > 0 && /[\p{L}\p{N}'’-]/u.test(text[s - 1])) s--;
      while (e < text.length && /[\p{L}\p{N}'’-]/u.test(text[e])) e++;
      if (s === e) {
        this.toast('Select some text to comment on.');
        return;
      }
      const start = from$.start();
      this.editor.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, start + s, start + e)));
      state = this.editor.state;
    }
    const id = newId('c');
    const quote = [...state.doc.textBetween(state.selection.from, state.selection.to, ' ').slice(0, 400)].slice(0, 200).join('');
    if (this.services.native) {
      if (!quote.trim()) { this.toast('Select some text to comment on.'); return; }
      this.draftComment = {id,quote,anchor:{from:state.selection.from,to:state.selection.to}};
      this.setActiveComment(id);
      this.rightPanel = 'comments';
      return;
    }
    this.suppressDirty = true;
    this.editor.view.dispatch(state.tr.addMark(state.selection.from, state.selection.to, schema.marks.comment.create({ id })).setMeta('addToHistory', false));
    this.suppressDirty = false;
    this.draftComment = { id, quote };
    this.setActiveComment(id);
    if (!this.inlineComments) this.rightPanel = 'comments';
  }

  cancelDraft() {
    if (!this.draftComment || !this.editor) return;
    const id = this.draftComment.id;
    this.draftComment = null;
    if (this.services.native) { this.setActiveComment(null); return; }
    this.suppressDirty = true;
    removeCommentMark(id)(this.editor.state, this.editor.view.dispatch);
    this.suppressDirty = false;
    this.setActiveComment(null);
  }

  async postDraft(body: string) {
    const draft = this.draftComment;
    if (!draft || !body.trim() || (this.services.native && !await this.flushSave())) return;
    const thread: CommentThread = {
      id: draft.id,
      quote: draft.quote,
      anchor: draft.anchor,
      authorId: this.services.user.id,
      authorName: this.services.user.name,
      body: body.trim(),
      createdAt: Date.now(),
      resolved: false,
      replies: [],
    };
    try {
      const persisted = await this.services.comments?.saveThread(this.docId, thread);
      this.comments = [...this.comments, persisted ?? thread];
      this.draftComment = null;
      if (!this.services.native) this.markDirty(); // standalone anchors live in the document
      this.refreshHighlights();
    } catch {
      this.toast('The comment could not be saved. Your draft is still open.', 'error');
    }
  }

  private async updateThread(id: string, fn: (t: CommentThread) => CommentThread) {
    const t = this.comments.find((c) => c.id === id);
    if (!t) return;
    const next = fn(structuredClone($state.snapshot(t)) as CommentThread);
    try {
      const persisted = await this.services.comments?.saveThread(this.docId, next);
      this.comments = this.comments.map((c) => (c.id === id ? persisted ?? next : c));
      this.refreshHighlights();
    } catch {
      this.toast('The discussion changed or you no longer have access. Reopen the document to refresh it.', 'error');
    }
  }

  reply(id: string, body: string) {
    if (!body.trim()) return;
    return this.updateThread(id, (t) => ({
      ...t,
      replies: [...t.replies, { id: newId('r'), authorId: this.services.user.id, authorName: this.services.user.name, body: body.trim(), createdAt: Date.now() }],
    }));
  }

  editComment(id: string, body: string, replyId?: string) {
    if (!body.trim()) return;
    return this.updateThread(id, (t) =>
      replyId
        ? { ...t, replies: t.replies.map((r) => (r.id === replyId ? { ...r, body: body.trim(), editedAt: Date.now() } : r)) }
        : { ...t, body: body.trim(), editedAt: Date.now() },
    );
  }

  deleteReply(id: string, replyId: string) {
    return this.updateThread(id, (t) => ({ ...t, replies: t.replies.filter((r) => r.id !== replyId) }));
  }

  resolve(id: string, resolved = true) {
    if (resolved && this.activeComment === id) this.activeComment = null;
    return this.updateThread(id, (t) => ({ ...t, resolved, resolvedAt: resolved ? Date.now() : undefined }));
  }

  async deleteThread(id: string) {
    try {
      await this.services.comments?.deleteThread(this.docId, id);
      this.comments = this.comments.filter((c) => c.id !== id);
      if (this.editor && !this.services.native) removeCommentMark(id)(this.editor.state, this.editor.view.dispatch);
      if (this.activeComment === id) this.activeComment = null;
      this.refreshHighlights();
      if (!this.services.native) this.markDirty();
    } catch {
      this.toast('The thread could not be deleted.', 'error');
    }
  }

  commentPosition(id: string) {
    if (!this.editor) return null;
    const thread = this.comments.find(item => item.id === id) ?? (this.draftComment?.id === id ? this.draftComment : null);
    return thread?.anchor ? anchoredRange(this.editor.state.doc,thread) : commentRange(this.editor.state.doc,id);
  }

  /** Selects a comment's anchor text and scrolls to it. */
  focusComment(id: string) {
    if (!this.editor) return;
    const range = this.commentPosition(id);
    this.setActiveComment(id);
    if (!range) return;
    const tr = this.editor.state.tr.setSelection(TextSelection.create(this.editor.state.doc, range.from)).scrollIntoView();
    tr.setMeta('fp-keep-active', true);
    this.editor.view.dispatch(tr);
  }

  /* ------------------------------------------------------------- misc */

  setZoom(z: number | 'fit') {
    this.zoom = z;
    this.savePrefs();
  }

  closeFind() {
    this.findOpen = false;
    if (this.editor) clearFind(this.editor.state, this.editor.view.dispatch);
    this.editor?.focus();
  }

  setMode(mode: 'editing' | 'viewing' | 'suggesting') {
    if (mode !== 'viewing' && (this.role === 'viewer' || this.role === 'commenter')) {
      this.toast('You have view-only access to this document.');
      return;
    }
    this.mode = mode;
    if (mode === 'suggesting') this.rightPanel = 'review';
    this.editor?.refresh();
  }

  get reviewChanges() {
    return this.ed ? pendingChanges(this.ed.doc) : [];
  }

  get canReview() {
    return !this.collaborationFrozen && !this.printPreview && (this.role === 'owner' || this.role === 'editor');
  }

  navigateChange(direction: number) {
    const view = this.editor?.view;
    const changes = this.reviewChanges;
    if (!view || !changes.length) return;
    const position = view.state.selection.from;
    const match = direction > 0 ? changes.find(item => item.ranges[0].from > position) ?? changes[0] :
      changes.slice().reverse().find(item => item.ranges[0].from < position) ?? changes.at(-1);
    if (!match) return;
    const range = match.ranges[0];
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)).scrollIntoView());
    view.focus();
  }

  selectChange(id: string) {
    const view = this.editor?.view;
    const range = this.reviewChanges.find(item => item.change.id === id)?.ranges[0];
    if (!view || !range) return;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)).scrollIntoView());
    view.focus();
  }

  confirmAllChanges(accept: boolean) {
    if (!this.canReview || !this.reviewChanges.length) return;
    const action = accept ? 'Accept all changes' : 'Reject all changes';
    this.dialog = { kind: 'confirm', data: {
      title: action,
      message: 'Apply this decision to every pending change in the document?',
      confirm: action,
      onConfirm: () => this.resolveChange(accept),
    } };
  }

  resolveChange(accept: boolean, id?: string) {
    if (!this.canReview || !this.editor) return;
    const view = this.editor.view;
    const transaction = decideChanges(view.state, accept, id);
    if (transaction) view.dispatch(transaction);
    else this.toast('This decision depends on another pending change or on formatting the file did not keep. Decide the related changes first.', 'error');
  }

  async exportPdf() {
    if (!this.editor) return;
    if (this.reviewChanges.length) {
      this.toast('Resolve tracked changes before downloading a PDF. Use DOCX or ODT to preserve them.', 'error');
      return;
    }
    if (!window.confirm('PDF download uses standard fonts. For the closest match to the editor or full Unicode, use File → Print and select Save as PDF. Continue?')) return;
    if (!this.confirmLiveContent()) return;
    if (this.contentLoading()) return;
    this.headerFooterEdit = null;
    flushSync();
    try {
      const view = this.editor.view;
      const pdf = await downloadLayout(view.dom, view.state.doc.attrs.page as PageSetup, this.title);
      this.download(pdf, this.title, 'pdf');
    } catch (error) {
      this.toast(error instanceof Error ? error.message : 'The PDF could not be downloaded.', 'error');
    }
  }

  /** Opens the browser's print dialog; layout is adjusted in beginPrint/endPrint (also used for the browser's own Print menu). */
  print() {
    if (!this.confirmLiveContent() || this.contentLoading()) return;
    this.beginPrint(true);
    window.print();
    // Some browsers return before printing finishes and fire afterprint later; endPrint is idempotent.
    setTimeout(() => this.endPrint(), 0);
  }

  private printSheet: CSSStyleSheet | undefined;
  private savedGap = 16;

  /** Lays pages out edge to edge at 100% with the paper size set for the printer. */
  beginPrint(confirmed = false) {
    if (!this.editor || this.printing || this.closed) return;
    this.printNotice = !confirmed && this.liveContent().length > 0;
    const ed = this.editor;
    const g = pageGeometry(ed.state.doc.attrs.page as PageSetup);
    // An adopted sheet, because the Shell's content security policy refuses style elements. Only numbers go into it.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`@page { size: ${g.width}px ${g.height}px; margin: 0; }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    this.printSheet = sheet;
    this.savedGap = ed.pagination.options.gap;
    ed.pagination.options.gap = 0;
    this.printing = true;
    document.documentElement.classList.add('fp-printing');
    ed.pagination.relayout();
    flushSync();
  }

  endPrint() {
    if (!this.printing || !this.editor) return;
    this.printing = this.printNotice = false;
    document.documentElement.classList.remove('fp-printing');
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== this.printSheet);
    this.printSheet = undefined;
    if (this.closed) return;
    this.editor.pagination.options.gap = this.savedGap;
    this.editor.pagination.relayout();
  }

  setMark = setMark;
}

export function isMac() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

export type { PMNode };
