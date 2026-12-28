# PRD 0049 — Documents Office fidelity

Status: **Done.** Microsoft Word results are a manual owner item. The rest of Documents Increment 4. The [Documents PRD](0014-documents-native.md) holds the shared context, and [0014-4](0014-4-documents-office-interoperability.md) holds the first qualified subset and the gates O1 to O5 and R1 to R4.

## Requirements

Each of these is an explicit acceptance gate in the Documents PRD that the first subset did not meet:

- Section breaks and section-specific page layouts.
- Advanced pagination, including multi-page tables.
- Floating objects and advanced image positioning.
- Full tracked-review interchange with DOCX and ODT.
- Threaded comment interchange.
- Font fidelity and broader compatibility, with the fixtures of gate O4 and independent Office-compatible clients.

Each needs real document fixtures, explicit warnings or refusal for unsupported content, and the verification rules of gate O4. Results with actual Microsoft Office are manual and go on the [owner checklist](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/owner-checklist.md#client-interoperability).

## Provisional decisions

These took the recommended answer and wait for the owner's confirmation:

- A construct that stops conversion with a message and keeps the original file satisfies "explicit warnings or refusal".
- "Full" tracked review means every property the editor can hold. Conversion stops at a tracked change to anything else. Three cases convert with a specific warning instead: tracked formatting of a paragraph mark, tracked paragraph settings that the editor does not show beside ones it does, and a tracked change between two paragraph styles that look the same in the editor.
- OpenDocument has no element for tracked table rows, page setup, cell color or the previous state of formatting. Documents stores those in extension attributes and warns that other editors may drop them.

## What each requirement covers

| Requirement | Kept and verified | Refused with a message |
| --- | --- | --- |
| Section breaks and layouts | Next-page sections with their own paper and margins. Later sections share the document's header and footer. | Continuous sections, columns, custom paper sizes, headers that differ between sections, restarted page numbers. |
| Advanced pagination | Tables that cross pages repeat their header and keep merged rows together. A paragraph keeps at least two lines on each side of a page boundary. | None. A merged row group taller than a page and "keep with next" follow the editor's own layout. |
| Floating objects and images | Inline, centered, and left or right wrapped images. Text distances are approximate. | Fixed offsets, shapes, text boxes, and cropped images, which would otherwise show what the author cropped away. |
| Tracked review | Text; character and paragraph formatting; paragraph breaks in body text, headings, lists and cells; list membership; table rows and whole proposed tables; cell color; paper size and margins. | Table layout, merged cells, vertical merges in a table with row changes, nested list levels, tracked objects and links. |
| Threaded comments | Replies, resolved state and the selected range. A comment may start inside a tracked change in Word. | Nested threads, which neither Word nor Documents creates. |
| Fonts and compatibility | Font names, theme fonts and substitution warnings. Named styles, nested and continued lists, Word page fields and header tabs. | Footnotes, content controls, custom numbering formats, embedded objects, hidden text and table rows, unknown table content. |

Some cases convert with a warning instead. Paragraph borders, shading, tab stops, Word highlight colors, image rotation and positions within a linked page are not kept. A Word move opens as a deletion and an insertion. A tracked paragraph style change is one decision that also holds the text formatting of both styles. Rejecting it restores the text wherever the text follows the new style. Formatting that the text sets for itself stays, except where it repeats the new style, which import warns about. If only the style is rejected, tracked text formatting in the same paragraph still returns to its look under the new style. Import warns about it and names the safe order: reject the text formatting first, or everything together. A page break inside a restyled Word paragraph divides it into two paragraphs. They share one decision until a DOCX export, which gives each its own; the text and look stay the same. A Writer change that crosses paragraphs opens as one decision for each text part and paragraph break.

## Evidence, 2026-12-27

- **Round trips.** The [fidelity browser tests](../../tests/e2e/fidelity.spec.ts) save each sample as DOCX and ODT, reopen it and compare the whole document. They then accept and reject every change in both the original and the reopened copy and compare the results.
- **Tracked styles.** [Unit tests](../../tests/unit/office-styles.test.ts) cover six style changes with each of 14 paragraph contents, among them bold words, tabs, links, line breaks, comments and other tracked text. Each file opens, accepting and rejecting everything give the look of an untracked file, and DOCX and ODT copies hold the same decisions. Word and Writer see real paragraph styles, so they can reject the change too; Writer kept them when it saved the DOCX.
- **Word structure.** Packages written the way Word writes them cover tracked rows with tracked text inside, comments that divide a change, comment identifier parts, style numbering, page fields and inherited section headers.
- **Service.** [The backend fixture](../../tests/backend.py) refuses invalid previous properties, a forged author, and a peer who extends or rewrites another person's decision. A peer can still decide it.
- **Collaboration.** Unit tests cover suggesting, editing around a pending decision, undoing a proposal, and two clients that converge after a peer rejects it. An editor sends its document schema version with every edit. The service refuses another or missing version, because an editor left open across an upgrade drops the attributes it does not know, and pending paragraph, row and page decisions with them. The tab then stops, offers a page reload and keeps a download of unsent text available. A tab from before this check shows its older message about edits that could not be reconciled.
- **Independent client.** LibreOffice Writer 24.2.7.2 opened every sample. The [verifier](../../tests/fixtures/office/verify-writer.py) checks page counts and sizes, replies, table headers and revision markers in both directions. Files that Writer saved again are retained in [`fidelity/writer`](../../tests/fixtures/office/fidelity/writer/), and the browser tests reopen and decide them.
- **Schema.** Every generated DOCX part except the Microsoft comment extension passed the ISO/IEC 29500-4 transitional WordprocessingML schema in a one-time local check.

- **Import limits.** Conversion counts XML elements before parsing, measures a table before mapping it, and charges the UTF-8 size of expanded text, links and images to one 24 MiB budget. The finished document is measured again, with its structure, before upload. Conversion yields to the browser between paragraphs, text runs and tracked changes, and stops there after 30 seconds. Parsing one XML part, laying out one table and building the final document run without a pause; the browser tests limit any single freeze to 5 seconds with 30,000 table rows and 1,000 deletions. Header, font, link and image description limits count bytes, as the service does. [Unit](../../tests/unit/office-limits.test.ts) and [browser](../../tests/e2e/office-limits.spec.ts) tests cover the limits with hostile files, and [further unit tests](../../tests/unit/office-refusals.test.ts) cover refused and dropped content.

Observed limits in Writer 24.2.7.2:

| Writer action | Result |
| --- | --- |
| Saves a DOCX | Keeps text, break, character and paragraph formatting decisions. Drops table row, page setup and cell color decisions. Documents warns about rows before the DOCX download. |
| Saves an ODT | Keeps text and break decisions, and character formatting without its previous state. Drops the extension attributes. Documents warns before the ODT download. |
| Converts an ODT with replies to DOCX | Keeps the text and flattens the thread. Documents warns before the ODT download. |

Exact rendering and embedded fonts are not qualified: font availability and metrics differ by client.

Regenerate the samples with `OFFICE_OUTPUT=/writable/folder bash tests/e2e.sh office fidelity`. The three `writer-*.odt` files and `fidelity/writer/paragraphs.odt` came from Writer converting small synthetic DOCX files. Other software may discard the extension attributes when it saves a document again, after which a formatting change can only be accepted.

These checks do not qualify a Registry installation or Microsoft Word.
