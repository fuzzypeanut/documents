# PRD 0049 — Documents Office fidelity

Status: **In progress; remaining work is listed under [Remaining](#remaining).** The rest of Documents Increment 4. The [Documents PRD](../Done/0014-documents-native.md) holds the shared context, and [0014-4](../Done/0014-4-documents-office-interoperability.md) holds the qualified subset, its gates O1 to O5 and R1 to R4, and the evidence. Feature expansion was frozen at integration. Starting this PRD needs the owner to lift that freeze, which has not happened.

## Requirements

Each of these is an explicit acceptance gate in the Documents PRD that the qualified subset does not meet:

- Section breaks and section-specific page layouts.
- Advanced pagination, including multi-page tables.
- Floating objects and advanced image positioning.
- Full tracked-review interchange with DOCX and ODT.
- Threaded comment interchange.
- Font fidelity and broader compatibility, with the fixtures of gate O4 and independent Office-compatible clients.

Each needs real document fixtures, explicit warnings or refusal for unsupported content, and the verification rules of gate O4. Results with actual Microsoft Office are manual and go on the [owner checklist](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/owner-checklist.md#client-interoperability).

## Remaining

| Requirement | State |
| --- | --- |
| Section breaks and section layouts | Met for next-page sections. Continuous sections, columns and per-section headers stop conversion with a message. |
| Advanced pagination, multi-page tables | Met, within the boundary recorded below. |
| Floating objects and image positioning | Met for paragraph-aligned images. Fixed offsets, shapes and cropping stop conversion. |
| Full tracked-review interchange | **Open.** Paragraph, section, table and numbering property revisions are refused, and OpenDocument cannot carry table row revisions. |
| Threaded comments | Met for one reply level. Nested threads are refused. |
| Font fidelity and broader compatibility | Names and substitution warnings are met with Writer as the independent client. **Open:** Microsoft Office, a manual item on the owner checklist. |

Provisional, pending the owner: a construct that stops conversion with a clear message and keeps the original file satisfies this PRD's "explicit warnings or refusal" rule. "Full" tracked review is still read literally, so this PRD stays in `Todo/`.

## Local fidelity evidence, 2026-12-26

| Area | Verified | Qualification boundary |
| --- | --- | --- |
| Sections | Insert a next-page boundary, change that section and undo the change. Both formats reopen with independent paper dimensions and margins. Writer rendered Letter portrait followed by A4 landscape at 612 × 792 and 842 × 595 points, rounded. | Continuous breaks, custom page sizes, columns and independent section headers are outside the tested subset. |
| Pagination | Chromium reopened a header plus 64 rows with vertical merges in each format. Continued pages repeat the header without changing the saved row count. Writer rendered both on two pages and retained header markers in both conversions. A paragraph that crosses a page boundary keeps at least two lines on each side. | Row groups taller than the page and "keep with next" remain open. |
| Images | Inline, centered block and left and right paragraph-wrapped PNGs retain size, label and wrapping in each format. Writer opened both landscape reports. | Text distances are approximate. Unsupported fixed positioning and shape objects stop conversion. |
| Review | A single pending text edit spanning plain and bold runs stays one decision in both formats. Chromium accepts and rejects character formatting changes and paragraph splits and joins after a round trip. Writer kept all three markers in each direction. | Writer ODT can lack prior styles. Those changes allow acceptance only. A Word move opens as a separate deletion and insertion, with a warning to decide both together. Paragraph, section and table property revisions and disjoint text runs stop conversion. |
| Table review | A Word table can carry proposed insertions and deletions for unmerged rows. Chromium reopened, accepted and rejected both operations. The API refused a forged row author, text added under a peer’s row decision and a table without an unchanged row. | Writer 24.2.7.2 saved all three row texts but discarded both revision markers. DOCX download warns about this. ODT download refuses pending row decisions. Vertical merges and changes to every row at once remain unsupported. |
| Comments | Chromium preserved replies, a resolved flag and a selected range in both formats. Imported replies are assigned to the importer by the service. Writer preserved the reply relationship converting DOCX to ODT. | Writer 24.2.7.2 retained both texts but lost the relationship converting ODT to DOCX. The ODT download warns before exporting replies. Nested threads are unsupported. |
| Fonts | DOCX document defaults and Latin theme names and OpenDocument face aliases resolve to family names. The image report retains Liberation Serif. | Font availability and metrics vary by client. The browser warns about substitution. Exact rendering and embedded fonts are unqualified. |

The Docker builds passed the type checker, 54 frontend unit tests, 2 Rust tests and all
52 Chromium tests (`bash tests/e2e.sh`, also run by CI). The backend fixture ran with PostgreSQL and Authorization,
including a resolved imported thread, duplicate and forged reply metadata
refusals, section metadata validation, paragraph revision bounds, reviewer
identity, prior style validation and restart. A temporary key and fixture
digest verified the signed manifest and Chromium mounted the native bundle.
These checks do not qualify a Registry installation or Microsoft Word.

The retained [fidelity corpus](../../tests/fixtures/office/fidelity/) covers
the edited report and résumé, a contract with mixed layout, merged tables,
images and formatting, and review threads. Earlier independent Writer
correspondence and tracked changes live in its parent folder. Unsupported
fixtures are generated by [the browser tests](../../tests/e2e/office.spec.ts)
so malformed packages need never enter an editor outside the fixture.

Run `OFFICE_OUTPUT=/writable/folder bash tests/e2e.sh office` to regenerate the samples. The
[Writer verifier](../../tests/fixtures/office/verify-writer.py) runs against
the retained samples with Python 3 and LibreOffice Writer 24.2.7.2 in an
isolated container. It checks page counts, page dimensions and the converted
reply text, revision types and table headers. It reports the independently observed thread limitation.

The three `writer-*.odt` review samples came from Writer converting small
synthetic DOCX paragraphs with inserted or deleted paragraph marks or a
run formatting change. The tests exercise imported decisions and verify
that a missing prior style disables rejection. Documents stores the prior
style as an extension reference alongside the ODF formatting change.
Other software may discard this reference when re-saving the document.
