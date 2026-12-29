# PRD 0071 — Documents settings

Status: **Done** in this repository. Implements the [shared Office requirements](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Done/0071-office-settings-levels.md) in the standalone editor. The shared PRD stays open until the other editors are done and the platform has taken up these versions.

| Requirement | Behavior | Verification |
| --- | --- | --- |
| O-1 | Signed settings, scoped storage, revision checks, idempotent changes and authorized, audited diagnosis | Manifest, Rust and service tests. Live exchanges are validated against the platform settings v1 schemas. |
| O-2 | Blank documents use the effective page setup, whether created in Documents or from Files. Existing documents, copies and imports keep their pages. | Service and browser tests: default, personal change, locked |
| O-3 | Browser values are saved once if the member has none on the server, then removed from the browser. Other browsers read the saved values. | Unit tests; Chromium test with two contexts |
| O-4 | When settings cannot be loaded, the library and editor open with the last known values and say so. | Chromium test |

## Settings

| Setting | Level |
| --- | --- |
| `page-setup` | Server, organization, personal (`override`) |
| `library-layout`, `theme`, `zoom`, `show-ruler`, `show-outline`, `show-word-count`, `spellcheck` | Personal |

The page setup field combines paper, orientation, top, right, bottom and left
margins in points, and background color in one override. For example,
`a4 portrait 72 72 72 72 #ffffff` keeps the four margins together under a
single lock. The service resolves it inside the creation transaction when a
blank document requests `useDefaultPage`, or when Files creates a blank
document through the resources capability.

Only changed preferences are stored. Without a theme choice, the hosted editor
follows the workspace theme, as in Spreadsheets and Presentations. An explicit
personal page default is stored even if it equals the inherited one.

The hosted editor uses an organization and member scoped cache. The standalone
editor keeps its browser preferences. A failed migration, or a page default
that a higher level has locked, leaves its browser value in place.

The application role cannot change or remove settings receipts or audit rows.
Diagnosis records are local to the application database and exclude values.

## Verification

Run on AMD64 on 2026-12-27 with the platform at `03cc2137db6d0cd5290253c8be7d723251dcbed3`.
The pull request workflow runs the same checks.

- The Docker builds in README.md, with the Rust and web unit tests (56 web tests).
- `tests/manifest.sh` signs the native module and settings declarations with
  a temporary key and a synthetic image digest.
- `tests/run-backend.sh` runs the application against PostgreSQL and
  Authorization, including a restart.
- `tests/settings-browser.mjs` mounts the built module in independent Chromium
  contexts with a simulated settings transport.

Installation of a signed release was not tested. It belongs to publication ([0052](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0052-component-repositories.md)).
