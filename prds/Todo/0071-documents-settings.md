# PRD 0071 — Documents settings

Status: **Implemented locally, on hold.** The shared PRD says that the Office feature freeze must be lifted, or this work exempted, before it starts. That is an open owner question. Passed locally: the web build with its 50 unit tests, the 2 Rust tests, the signed manifest check, the Chromium settings test and the service test against PostgreSQL and Authorization. **Not yet run on this branch:** hosted CI and a signed installation. Implements the [shared Office requirements](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0071-office-settings-levels.md) in the standalone editor.

| Requirement | Expected behavior | Verification |
| --- | --- | --- |
| O-1 | Signed settings, scoped storage, revision checks, idempotent changes and authorized diagnosis | Manifest, Rust and service tests |
| O-2 | Blank documents use the effective page setup. Existing and imported content keep their pages. | Service and browser tests |
| O-3 | A browser choice is imported only if absent, then removed locally. Other contexts read the saved value. | Chromium contexts |
| O-4 | When a read fails, a member sees the last known choice and a warning. | Chromium offline check |

The signed page setup field combines paper, orientation, top, right, bottom
and left margins in points, and background color in one override. For example,
`a4 portrait 72 72 72 72 #ffffff` keeps the four margins together under a
single lock. The service resolves the field inside the creation transaction
when a blank document requests `useDefaultPage`. Imports and copies omit it.

## Verification on 2026-12-26 and 2026-12-27

The Docker builds in README.md passed 2 Rust and 50 web tests.
The pinned platform was `03cc2137db6d0cd5290253c8be7d723251dcbed3`.
The following checks passed locally on AMD64. Once there is a pull request, its
workflow runs them too. The service test (`tests/run-backend.sh`) passed on
2026-12-27 (UTC), including the restart and the settings v1 contract check.

- `tests/manifest.sh` signs the native module and settings declarations with
  a temporary key and a synthetic image digest.
- `tests/run-backend.sh` runs the application against PostgreSQL and Authorization,
  restarts the application, and validates live HTTP exchanges against the
  platform settings v1 schemas. Diagnosis records are local to the application
  database and exclude preference values.
- `tests/settings-browser.mjs` mounts the built module in independent Chromium
  contexts. A simulated settings transport tests one-time migration, an
  existing server preference, offline use and cache isolation between members.
  In the real editor, a member saves a personal page default, an organization
  lock disables that control and names its level, and a new document asks the
  service to apply the default.

The hosted editor uses an organization and member scoped cache. The standalone
editor keeps its browser preferences. A failed migration leaves its browser
source available for retry.
