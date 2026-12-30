# FuzzyPeanut Documents

[Application PRDs](prds/README.md)

## Standalone builds

Run from this repository with Docker. The backend uses the Rust SDK and Office provider from the platform revision in `compat/suite.json`. The frontend uses the design system at the same revision. Update the Cargo manifest, lockfile and suite pin together.

```sh
docker build -f Web.Dockerfile .
bash tests/e2e.sh
docker build --target test .
docker build .
```

The web build checks types, runs unit tests and builds both the standalone editor and the native module. The final web image carries the native distribution under `/dist`. Signed installation and retained-data qualification remain open under PRD 0052.

A paginated, browser-based word processor for the FuzzyPeanut groupware suite, built with **Svelte 5, TypeScript and Vite** on top of the **ProseMirror** editing toolkit. It runs standalone (documents are kept in the browser) and is designed to be embedded in FuzzyPeanut, which supplies identity, storage, sharing and collaboration through the TypeScript interfaces described below.

Google Docs was the functional benchmark; the interface, icons, sample content and code are original.

```bash
npm install
npm run build        # → dist/ (static files, works from any path)
npm test             # unit tests (Vitest, no browser)
npm run test:e2e     # functional browser tests (Playwright + Chromium)
npm run check        # type-check Svelte + TypeScript
```

Open `dist/index.html` through any static web server. URL fragments: `#new` (blank document), `#sample` (sample report), `#doc=<id>` (a stored document).

---

## What you can do

| Area | How |
| --- | --- |
| Rich text | Bold, italic, underline, strikethrough, superscript, subscript, text colour, highlight, 14 font families, any size 1–400 pt, change case, clear formatting, paint format |
| Paragraphs | Normal text, Title, Subtitle, Heading 1–6; left/centre/right/justified; line spacing (single, 1.15, 1.5, double); space before/after; left, right and first-line indents |
| Lists | Bulleted (4 bullet styles), numbered (5 numbering styles), checklists; nesting with Tab / Shift+Tab; autoformat (`- `, `1. `, `[] `) |
| Tables | Insert from a size grid; add/delete rows and columns; merge/unmerge; header row; cell background; drag column borders to resize; Tab moves between cells |
| Images | Upload, paste or drag-and-drop; resize with 8 handles (corners keep proportions, Shift = free); in line, wrap left, wrap right, break text; alt text; reset size |
| Links | Ctrl+K dialog, link bubble (open, copy, edit, remove), unsafe `javascript:` URLs rejected |
| Pages | Real page layout with page breaks (Ctrl+Enter), paragraphs split between lines across pages; paper size (Letter, Legal, Tabloid, Statement, Executive, A3, A4, A5, B5), orientation, margins, page colour, "set as default" |
| Headers & footers | Double-click the top/bottom margin; left/centre/right slots with page number, page count, title and date fields; different first page; page numbering with start number |
| Find & replace | Ctrl+F / Ctrl+H; match case, whole words, regular expressions with `$1` groups; replace one or all (one undo step) |
| Undo / redo | Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z; every command is its own step, typing is grouped; page setup and header changes are undoable |
| Clipboard | Native cut/copy/paste (keeps formatting, tables, lists, images); paste without formatting (Ctrl+Shift+V); Edit-menu clipboard items |
| Comments | Select text → Ctrl+Alt+M; reply, edit, delete, resolve, re-open; cards beside the page; "All comments" panel with open/resolved filters |
| Outline | View → Show outline; click a heading to jump |
| Word count | Tools → Word count (Ctrl+Shift+C), selection-aware; optional live count in the status bar |
| Printing | File → Print (Ctrl+P) prints pages at the document's paper size with headers and footers; File → Print preview. With live content, File → Print asks first; the browser's own Print menu cannot ask, so its preview and print have a line that says so |
| Zoom | 50–200 %, Fit; toolbar, View menu, status bar, Ctrl+Alt+= / Ctrl+Alt+− |
| Ruler | Drag the grey margin edges to change page margins; drag the blue markers for left, first-line and right indents |
| Documents | Autosave with status, New, Open, Make a copy, Rename, Delete, Import (.fpdoc, .html, .txt), Download (.fpdoc, .html, .txt, .md), version history (automatic + named versions, preview, restore) |
| Sharing | Share dialog: people and roles, general access, copy link (recorded through the sharing service) |
| Views | Editing / Viewing modes, light / dark / system theme (pages stay white), hide menus (Ctrl+Shift+F), full screen |
| Discoverability | Context menu, Help → Keyboard shortcuts (Ctrl+/), Search the menus (Alt+/) |

## Architecture

```
src/
  model/        Document model — pure data, no DOM; runs in Node
    schema.ts     ProseMirror schema (text blocks with named styles, lists, tables, images, page breaks, marks)
    page.ts       Paper sizes, margins, header/footer setup and page geometry
    document.ts   Stored format, JSON (de)serialisation and repair, comment threads
    styles.ts     Fonts, paragraph styles, spacing
    stats.ts outline.ts samples.ts
  engine/       Editing engine — ProseMirror commands and plugins
    commands.ts   All editing commands as (state, dispatch) functions (testable without a browser)
    pagination.ts Page layout plugin
    find.ts       Find & replace plugin
    comments.ts   Comment highlight plugin
    imageView.ts  Image node view with resize handles
    keymap.ts inputRules.ts collab.ts
    editor.ts     EditorController: the only object the UI uses to talk to ProseMirror
  integration/  Host boundary
    types.ts      Interfaces (persistence, revisions, comments, sharing, collaboration, formats)
    local/        Replaceable local adapters (IndexedDB, in-memory) and file formats
  commands/     Command registry (menus, toolbar, shortcuts, palette all use it) and menu structure
  state/        AppState: workflows (open/save/autosave, comments, versions, import/export, printing)
  ui/           Svelte components (title bar, menus, toolbar, ruler, canvas, panels, dialogs)
  styles/       Design tokens (light/dark), app chrome, document and print styles
```

* **The document** is a ProseMirror node tree. Page setup and headers/footers are attributes of the document node, so they're saved, undone and synchronised like any other edit.
* **Commands** are plain functions; menus, the toolbar, the context menu, shortcuts and "Search the menus" are all generated from `src/commands/registry.ts`. A new feature is a new command.
* **Pagination** (`engine/pagination.ts`): the text is one continuous editor as wide as the page's text area. After each change (in the next animation frame) the plugin measures the layout and inserts invisible spacers wherever a line would cross a page's bottom margin, pushing the rest onto the next page. Paragraphs split between lines; page breaks force a new page. Page backgrounds, headers and footers are drawn behind the text from the resulting page count. A 38-page document re-paginates in ~8 ms per keystroke.
* **Theming**: CSS custom properties in `styles/tokens.css`; `data-theme` on `<html>` switches the chrome. Document colours are separate tokens and never themed.

## Integration with FuzzyPeanut

```ts
import { mountDocuments } from './src/main';
import type { DocumentServices } from './src/integration/types';

const services: DocumentServices = {
  user: { id: 'u42', name: 'Ada Lovelace', email: 'ada@example.org' }, // from FuzzyPeanut identity
  documents: myServerRepository,   // DocumentRepository
  revisions: myRevisionService,    // RevisionService
  comments: myCommentsService,     // CommentsService
  sharing: mySharingService,       // SharingService (roles decide read-only mode)
  formats: [...builtInFormats(), myDocxFormat], // DocumentFormat[]
  collaboration: myCollabAuthority, // optional CollabAuthority
};
mountDocuments(document.getElementById('documents')!, services);
```

| Interface | Purpose | Local adapter |
| --- | --- | --- |
| `DocumentRepository` | list / load / save / remove documents, optional `watch` for external changes | `LocalDocumentRepository` (IndexedDB; notices saves from other tabs via BroadcastChannel) |
| `RevisionService` | automatic and named versions, preview, rename | `LocalRevisionService` |
| `CommentsService` | comment threads with replies and resolved state, optional live `subscribe` | `LocalCommentsService` |
| `SharingService` | people, roles, general access, link, current user's role | `LocalSharingService` (records settings; enforcement is the server's job) |
| `CollabAuthority` | prosemirror-collab style step authority + optional presence | `MemoryCollabAuthority` (in-process; tested with two concurrent clients) and `createCollabConnector` in `engine/collab.ts` |
| `DocumentFormat` | import/export converters | native `.fpdoc`, HTML, plain text, Markdown (export) |

All local adapters share a tiny `KeyValueStore` (`IndexedDbStore` or `MemoryStore`), so tests can run against memory.

## Tests

* `tests/unit` (Vitest, 45 tests): schema and JSON round-trips, HTML paste parsing (incl. Google-Docs-style wrappers and unsafe links), every editing command, lists, tables, images, links, undo/redo semantics, find & replace, statistics, outline, page geometry, all local adapters, import/export formats and two-client collaboration convergence.
* `tests/e2e` (Playwright, 21 tests): real typing and shortcuts, toolbar, menus, context menu, palette, clipboard, links, find & replace, tables, image upload/resize/wrap, pagination correctness (every line inside a page's text area), page breaks, page setup re-flow, headers/footers/page numbers, comments lifecycle, autosave + reload, download/import round-trips, version restore, outline, word count, zoom, theme, view mode, print preview, print layout, sharing, phone layout, and long-document performance.
* `src/model/samples.ts` provides the representative documents (multi-page report with tables, merged cells, images, lists, checklists, comments, page break, headers/footers; a long document generator).

The Playwright config uses Playwright's own Chromium if installed, otherwise the newest cached build, or `PLAYWRIGHT_CHROMIUM=/path/to/chrome`.

## Licensing

Runtime dependencies: `svelte` (MIT), `prosemirror-*` including `prosemirror-tables` and `prosemirror-collab` (MIT), `@lucide/svelte` icons (ISC). No web-font service, SaaS, telemetry or per-user licensing. Fonts are the user's installed fonts with metric-compatible open fallbacks (Liberation, Carlito, Caladea).

## Not supported (yet)

Being explicit about the gaps:

> This list describes the standalone editor build. The signed native application adds DOCX and ODT import and download, direct PDF download, suggesting mode with tracked review, network collaboration and enforced sharing. See [Native development candidate](#native-development-candidate) and the [verification record](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/verification-documents.md).

* **Pagination** moves rows to the next page, keeps overlapping vertical merges together, repeats leading header rows and keeps at least two lines of a paragraph on each side of a page boundary. A single row group or image taller than a page can overflow. "Keep with next" remains open.
* **Sections** start on a new page with their own paper size, orientation and margins. Use Insert → Break → Section break (next page), then File → Page setup within that section. Headers and footers use one document-wide set of text slots plus an optional first-page variant.
* **Tracked changes** preserve text, paragraph breaks, character and paragraph formatting, list membership, table rows, cell color, and paper size and margins in DOCX and ODT. A Word move opens as a separate deletion and insertion. Tracked changes to table layout, merged cells and nested list levels stop conversion.
* **Image positioning** supports inline and paragraph-aligned left or right wrapping during Office interchange. Fixed offsets, shape drawing and cropping remain unsupported.
* **Spelling** uses the browser's built-in checker (toggle in Tools); there is no grammar checking or dictionary management.
* **Import and export** support the documented DOCX and ODT subset and layout PDF downloads. Keep the source file for unsupported content and review the [fidelity evidence](prds/Done/0049-documents-office-fidelity.md) before using Office interchange.
* **Collaboration**: the interface, client connector and an in-memory authority exist and are tested, but there is no network authority and no live cursors/presence UI in the standalone build. Without a collaboration service, two tabs editing the same document will see a "Changed in another tab · Reload" notice rather than merging.
* **Sharing and permissions** are recorded by the sharing service; enforcing them, notifications and @mentions belong to FuzzyPeanut.
* **Clipboard menu items**: browsers may block reading the clipboard from a menu; the app then says to use Ctrl+V, which always works.
* **Printing** relies on the browser's print dialog and was verified in Chromium; page-size handling in other browsers' print engines may differ slightly.
* Phones can read and edit, but the interface is designed for desktop and tablets (toolbar scrolls sideways on small screens; comment cards move to the side panel).


## Native development candidate

The signed module mounts in the Shell and uses its scoped application request function. The personal Documents backend owns its PostgreSQL schema and has separate migration and runtime identities. The private API stores content and bounded PNG assets, records durable revisions and mutation receipts, and uses delegation verified by Authorization. The native browser rasterizes supported local image uploads and draws the persisted PNG through canvas. The Shell CSP stays in force. Opening a stale revision offers an explicit draft download or reload of the saved version.

From the Documents repository root, build the backend with `docker build -f Dockerfile -t fuzzypeanut-documents:implementation .` and the frontend with `docker build -f Web.Dockerfile -t fuzzypeanut-documents-web:implementation .`. The frontend artifact is `/dist/main.js`. Provision `fp_documents` with the existing independent database provisioner. The backend's `migrate` command takes `FP_DATABASE_URL_FILE`. Connected runtime configuration uses the existing fence-bound workload bundle, including `application.json`.

Run `FP_PLATFORM_DIR=/path/to/platform bash tests/run-backend.sh` against the isolated image. For signed composition, stage the exact OCI blobs and use `package.py BLOBS IMAGE@DIGEST FRONTEND PUBLISHER_KEY OUTPUT_MANIFEST --version RELEASE`. The default fixture key ID is `org.fuzzypeanut.documents-fixture-key`. Admit it only in the disposable Registry. Verify, approve and activate the package through the standard Registry and controller operations. The browser harness expects a synthetic account and the two disposable localhost Shell origins. Use the separate application and administration session boundaries.

[Private API](documents.openapi.json) · [License inventory and distribution obligations](LICENSING.md) · [Delivery and acceptance](prds/Done/0014-documents-native.md)

### Native document library and review

The native root opens the library. Individual documents use `/document/{id}` inside the Shell application route. Older links with `#doc={id}` forward to the canonical path. The library loads 25 rows per page and supports personal, recent, shared and starred views. The document list and its search, sort and view controls sit outside the editor. Future office applications can use the same interaction with their own resource contracts. Documents requires Files, and its documents and grants stay in the Documents database.

Owners select a person or group by name in the resource-scoped sharing picker. The server retains canonical IDs and rechecks eligibility on grant writes. The deployment must configure the Authorization sharing broker and its opt-in organization directory policy. Opening a shared document still requires the recipient's current organization and route authorization. Viewers can read the current version and discussion. Commenters can also participate in discussions. Editors can edit content, rename and use revision history. Owners manage grants and delete their documents. Owners can also grant access to a discoverable, approved group. The installation must admit the group IDs for the exact organization and Documents personal route in the existing Authorization group-check policy. Documents stores grants to those IDs and asks Authorization for current matches. The strongest current grant applies. Documents never stores group memberships.

Suggesting tracks paragraph text, character and paragraph formatting, paragraph breaks, page setup, cell color and rows in tables without vertical merges. When an imported formatting revision lacks its previous style, the review panel disables rejection. Retain the original file if the prior formatting may be needed. The [Office fidelity record](prds/Done/0049-documents-office-fidelity.md) lists tested conversions and known limits.

Review anchors store a selection and quoted text outside the document. If the recorded range no longer matches, a unique occurrence can reattach it. Ambiguous or removed text keeps its discussion in the comments panel. Revision restore writes a new document revision. The comment service and share grants remain separate from real-time editing.

Use the signed browser fixture `node tests/library-browser.mjs {login|run|persisted}` in the isolated deployment. It uses three synthetic native accounts, `/state/0.json` to `/state/2.json` with `login`, `password`, `code` (a recovery code), `actor` (the account ID) and `name` (the display name), and the actual Shell. If the deployment has the document from before the migration, that is checked too. Pass `DOCUMENTS_APP_ADDRESS` for a private ingress forward and `DOCUMENTS_APP_ORIGIN` for the corresponding configured HTTPS origin.

### Upgrade notes

- **Reload pages that were open before the update.** Edits now carry a document schema version, and the service refuses edits without one. A Documents page from before the update stops with "These edits could not be reconciled". Download a copy if it holds unsent changes, then reload the page in the browser. Later updates show a reload button instead.

### Native collaboration

The existing ProseMirror collaboration connector uses a versioned Documents endpoint over the Workspace Gateway. Editing clients submit ordered steps with retry keys. The Rust service applies steps with the same schema through a bounded embedded engine and commits the new snapshot, step log, revision and Audit receipt together. Current document roles are checked under the document lock for writes. Authorization is asked for the member's groups just before, so no lock waits for that answer. An 800 ms client poll pulls confirmed steps and short-lived cursor ranges without a separate service.

Operation replay retains up to 2,048 steps and 16 MiB of stored steps per document. Older editors can submit a revision-checked snapshot through the existing API, which resets the operation stream. Editing steps carry the document schema version of the editor. After an upgrade that changes it, a tab that was open must reload before it can write. An open editor rebases pending operations while retained history covers the gap. When it cannot rebase, the editor preserves the open draft for download and offers to reopen the saved version. Unsubmitted steps can rebase while the tab remains open. The tab also journals the draft content in IndexedDB using AES-GCM. An authorized editor can reopen a retained draft as a private copy or download it. The browser record contains ciphertext, a scope fingerprint and timing metadata. Recovery requires current edit access and a fresh key from Documents. Browsers can only recover edits whose local storage transaction committed. Committed steps and revision history survive a service restart.

A member who loses all access while the document is open does not keep it on the page. After three refusals in a row from the service itself, the page removes the content and says what happened. It offers no download. Unsent changes stay in the encrypted draft in that browser and are offered again if access returns. A member who may still read keeps the page and can download unsent changes. An unavailable service or an answer from a proxy does not count as a refusal.

Every accepted edit is stored at once, as steps and as the newest state of the document. The version history does not get a copy for each of them. A copy names the member who edited last before it and can contain edits of others. The history keeps the state before an edit

- after an interval of five minutes, an hour from 64 MiB of such copies and a day from 256 MiB,
- when the state has new work of another member: after a minute, or at once when 1000 or more positions were replaced since the last copy,
- always before a large change: a restore, a large replacement, a whole save, or a decision about a suggestion that its member could not take back without the copy.

Each of the three kinds has its own share for each document: 1 GiB, or a quarter of what all copies of the owner's documents have left of 20 GiB, and always at least 64 MiB. When a share is full, the oldest copy gives way to the new one. Copies from before large changes stay for 30 days. If they fill their share earlier, the history panel says so. The work of another member is kept all the same, and copies at intervals go on. Sizes are those that PostgreSQL stores, after compression.

A member can store documents of 10 GiB, not counting copies. A server administrator changes this in the setting "Document space of each member". At the limit, documents can still be read, edited and deleted, but no new ones stored. Deleted documents count, because their content stays in the database: deleting does not free space.

The Audit receipt of a sharing change is content-free on the platform. The database also keeps who received or lost access and which role. Reading an earlier version is recorded. Refused requests are not recorded, except that a source records when it refuses its content to a member (see below). Changes to settings stay in the application's own audit table. If platform Audit refuses a record, the service logs its ID, delivers the later ones and tries that one again each hour.

Run `node tests/collaboration-browser.mjs {login|run|persisted}` in an isolated signed deployment with the synthetic account fixture. The test uses separate BrowserContexts for the owner and editor and exercises real sessions, PostgreSQL, Authorization and Gateway routing.

A migration creates a random 32-byte draft protection key in each installation's Documents database, so recovery drafts work without configuration and survive restarts, workload fences and a database restore. An operator can instead provision `draftKey` in the private `application.json` workload bundle, as a generated 32-byte, unpadded base64url value that stays the same for that installation. Documents derives a distinct AES-GCM key for each canonical account, organization and document. The browser imports the key as a non-extractable CryptoKey. A change of key makes older local drafts unreadable. Distribute the group admission file through the existing Authorization configuration.

Run `node tests/collaboration-browser.mjs {group|draft|measure}` in the signed browser fixture for group role changes and withdrawal, same-browser account isolation and recovery, and sustained browser-to-peer convergence. The group is `documents-review`, or the one that `/state/group.json` names with `id` and `name`; `opensApplication` says that it also opens Documents to its members. In `group` mode the test writes `/state/withdraw-ready` and gives an administrator 20 seconds to remove the second account from the group and write `/state/withdraw-done`.

Run `node tests/collaboration-browser.mjs paste` in the same fixture to send pasted and typed content to the real service. With `DOCUMENTS_BROWSER=firefox` it runs in Firefox. `DOCUMENTS_ORGANIZATION` names another organization than `owner-documents`.

The rules for values in a document are in `backend/validation.rs` for the service and in `src/model/stored.ts` for the editor. The tests of both read `backend/stored-values.json`. The editor changes pasted and imported content to these rules, and does not make an edit that the service would refuse.

## Files and Mail

Documents requires Files 1.0.0-dev.16 or later 1.x. The Registry refuses to install it with `DEPENDENCY_MISSING` until a compatible Files is active, and Files can't be removed while Documents is installed. The signed manifest contributes `open-editor` to the `org.fuzzypeanut.files.office-editors` extension point, so Files offers Documents to members who may use it (platform [PRD 0043](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Done/0043-office-editors-require-files.md)). Content, versions and grants stay in Documents. Files stores only references.

Documents provides the `org.fuzzypeanut.documents.resources` 1.0.0 capability ([contract](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/contracts/capabilities/office-resources.openapi.json)). In the same organization:

- Files can create a document from a folder, or link an existing one, and open it here.
- Mail, when installed, can attach a copy of a document, directly or through its Files link.

Copies are exported only in the native `.fpdoc` format (`application/vnd.fuzzypeanut.document+json`), up to 8 MiB. Standard formats such as DOCX, ODT and PDF are available from the editor's own export, not through the capability. Every request, including each chunk of an export, rechecks the member's current access to the document, and a copy grants the recipient no access to the original. [Interoperability record](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/evidence/native-interoperability-integration/README.md)

### Rewrite with AI

Tools → Rewrite with AI… hands the selected text of one paragraph to the application that the organization has selected for `fp.ai.text-generation` 1.0.0 (platform PRD 0103). Without such an application there is no command. The application's window, a dialog of the Shell, shows the text and where it goes, and sends nothing before the member's click. Documents names no model and has no key.

Replace puts the answer in as plain text, in one change that Undo takes back, or as a suggestion in suggesting mode. The new text keeps only the formatting that the whole passage had, and line breaks become spaces. If anybody changed the passage in the meantime, nothing is replaced and the member can copy the new text.

### Content of other applications

Insert → From another application lists the applications that provide tables or pictures (interface `fp.content.provider` 1.0.0, platform PRD 0101). The Shell shows the application's picker. Documents never runs code or markup of a provider: it checks the table or PNG picture and draws it itself.

- A fixed copy, the default, is part of the document. Everybody who can read the document can read it. Refresh takes a new copy with the access of the member who refreshes.
- Live content stores only the reference and the member's own description. Each reader gets the newest content with their own access. Earlier versions of the document show today's content too, and say so. Values that are on the screen stay there until the reader refreshes or opens the document again. After that, a reader who lost access sees none.

The element is `inserted_content` (`src/model/content.ts`, checked again in `backend/validation.rs`). A `.fpdoc` file with such an element has format version 2, which earlier releases refuse. DOCX, ODT, HTML, Markdown, text and PDF files get an ordinary table or picture without the reference. A document can have 60 such elements. A member adds them up to 50, which leaves room for others who add some at the same time. Undo stops at 50 too. An edit that is too large for one request is sent in several. If the service refuses a later one, the document has only the first part, and the recovery draft has all of it. A recovery draft opens with any number, and on import the ones over the limit become ordinary tables and pictures.

The audit records a change that puts in or renews such content as `insert_content`, and an imported document as `import`. The source records when it refuses content to a member, because only it knows, and a browser could leave it out.

Pull requests use the platform revision in `compat/suite.json`. Weekly and manually dispatched CI test the same application against the newest platform `v*` tag's contracts and deployment fixtures (main until the first tag). The SDK and design system stay pinned. These checks do not authorize a release or change the suite manifest.

## Settings

The hosted editor keeps each member's editor preferences, library layout and default page setup on the server ([PRD 0071](prds/Done/0071-documents-settings.md)). Server and organization administrators can set, and lock, the default page setup. It applies to blank documents created in Documents or from Files. Imports, copies and existing documents keep their own pages. Without a theme choice, the editor follows the workspace theme. After building the images, `tests/run-backend.sh` checks the settings service against PostgreSQL and Authorization, and `tests/settings-browser.mjs` checks migration and offline use in Chromium. The commands are in `.github/workflows/ci.yml`.

## Deleting an organization's data

An uninstall keeps the data. [maintenance/README.md](maintenance/README.md) describes the operation that deletes one organization's data, for the platform's purge. `bash tests/purge.sh` checks it against every migration, and fails when a migration adds a table that the operation does not know.
