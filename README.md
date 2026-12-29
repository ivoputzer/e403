# `e403`
[![ci](https://img.shields.io/github/actions/workflow/status/ivoputzer/e403/ci.yml?style=flat-square&label=ci)](https://github.com/ivoputzer/e403/actions/workflows/ci.yml)
[![cd](https://img.shields.io/github/actions/workflow/status/ivoputzer/e403/cd.yml?style=flat-square&label=cd)](https://github.com/ivoputzer/e403/actions/workflows/cd.yml)
[![dependencies](https://img.shields.io/badge/dependencies-0-blue.svg?style=flat-square&colorB=44CC11)](package.json)
[![linter](https://img.shields.io/badge/style-neostandard-brightgreen.svg?style=flat-square)](https://github.com/neostandard/neostandard)
[![coverage](https://img.shields.io/coverallsCoverage/github/ivoputzer/e403?branch=main&style=flat-square)](https://coveralls.io/github/ivoputzer/e403?branch=main)
[![node](https://img.shields.io/badge/node-24%2B-blue.svg?style=flat-square)](https://nodejs.org/docs/latest-v24.x/api)
[![version](https://img.shields.io/npm/v/e403.svg?style=flat-square&colorB=007EC6)](https://www.npmjs.com/package/e403)
[![license](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square&colorB=007EC6)](https://spdx.org/licenses/MIT)

Zero-dependency Node.js (`>=24.0.0`) npm package-name availability scanner, offline moniker-similarity `E403` collision predictor, `node:sqlite`-cached registry probe engine, and publish-first `0.0.0-draft.0` + GitHub repository bootstrapper.

---

## Why `e403` Exists

`e403` is named directly after npm's most expensive late-stage surprise:

```text
npm error code E403
npm error 403 403 Forbidden - PUT https://registry.npmjs.org/mq5 - Package name too similar to existing packages mqtt,mz,ms,mv,mri,msw,md5,mem,qs,q
```

Checking `npm view <name>` and seeing `404 Not Found` **does not mean an unscoped npm package name is publishable**:

1. **The "Build First, Blocked at Publish" Trap**: You check `npm view mq5`, see `404`, run `npm publish --dry-run` (all green), and spend days building a zero-dependency protocol implementation, test suite, README, benchmarks, CI/CD pipelines, and public GitHub repository around that moniker. At the very end, `npm publish` fails with `E403` because npm's server-side anti-typosquatting / moniker-similarity filter compares your short name against existing 1–4 character packages (`mqtt`, `mz`, `ms`, `mv`, `mri`, `msw`, `md5`, `mem`, `qs`, `q`).
2. **Dry-Run Blindness & No Manual Override**: `npm publish --dry-run` validates local tarball packaging only—it never invokes the registry's server-side moniker similarity check. Worse, npm Support does not manually override automated similarity `E403` blocks on unscoped package names without an enforceable registered trademark claim. Every reference, import path, CLI binary, badge, and repository has to be renamed from scratch.
3. **Inverting the Workflow**: `e403` flips the sequence so poisoned monikers fail in milliseconds instead of weeks:
   - **Step 1 — Offline SQLite Moniker Screening**: Syncs the public unscoped npm name corpus once into a local `node:sqlite` WAL database (`~/.cache/e403/registry.sqlite`) and evaluates punctuation stripping, `js`/`node`/`cli` affix stems, Damerau-Levenshtein edit distance, and digit/letter homoglyphs (`0<->o`, `1<->l/i`, `5<->s`, `2<->z`) offline in milliseconds.
   - **Step 2 — Cached HTTP `404` Verification**: Verifies surviving candidates against `https://registry.npmjs.org/<name>` with a token-bucket rate limiter and persists every result in SQLite `probes` so no moniker is queried twice within its TTL.
   - **Step 3 — Publish-Before-Repo Proof**: When claiming a single chosen name, `e403 claim <name>` publishes a minimal `0.0.0-draft.0` (`npm publish --access public --tag draft`) **before** initializing Git or calling `gh repo create`. If npm rejects with `E403`, `e403` parses the colliding package list from stderr, records `blocked_e403` in SQLite, removes the temporary directory, and aborts before touching GitHub—leaving zero orphan repositories.

---

## Requirements & Installation

Requires **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` `DatabaseSync`, Web Streams, `fetch`, and `node:util` `parseArgs` with **zero runtime dependencies**).

```bash
npm install -g e403
# or run directly via npx:
npx e403 --help
```

---

## CLI Usage

### 1. Sync the Unscoped Registry Corpus

Streams the public npm package name corpus via incremental Web Streams (constant low memory across 3M+ names) into `~/.cache/e403/registry.sqlite` (skips download when `< 7 days` fresh unless `--force` is passed):

```bash
e403 sync
e403 sync --force
```

### 2. Check Explicit Candidate Names

Screens candidates against `node:module` core built-ins, cached SQLite `known_packages` / `probes`, offline similarity rules, and live HTTP `404` checks:

```bash
e403 check mq5 qos2 m-test dgram mqwire zp64 tz60 e403
e403 check mqwire zp64 --json
```

Example output:

```text
NAME    STATUS        RISK     DIST  COLLISIONS / HINT
mq5     blocked_e403  high     1     ms,qs,md5
qos2    blocked_e403  high     1     qos
m-test  blocked_e403  blocked  0     m.test
dgram   invalid       invalid  -     Package name "dgram" conflicts with a Node.js core module or reserved name
mqwire  free          clear    2     -
zp64    free          clear    2     -
tz60    free          clear    2     -
```

### 3. Scan Generated Short or Patterned Candidates

Generate and verify 2–6 character monikers, readable CVCV/CVCC stems, or glob patterns (`?` letter/alnum, `#` digit, `[abc]` class, `*` wildcard):

```bash
# Scan 4-character pronounceable monikers
e403 scan --length 4 --pronounceable --limit 25

# Scan 6-character "*wire" candidates
e403 scan --pattern "??wire" --limit 20

# Scan prefixed or suffixed protocol names
e403 scan --prefix "mlx-" --length 6 --charset alnum
e403 scan --suffix "wire" --limit 15 --json
```

### 4. Claim a Single Chosen Package (`0.0.0-draft.0` First, Repo Second)

Preview the exact claim plan without writing files or hitting npm/GitHub:

```bash
e403 claim mqwire --owner ivoputzer --desc "Zero-dependency wire framing" --workflows --dry-run
```

Execute the atomic `0.0.0-draft.0` draft reservation + GitHub repository bootstrap:

```bash
e403 claim mqwire --desc "Zero-dependency wire framing" --visibility public --workflows
```

Once `0.0.0-draft.0` lands under `--tag draft` and `gh repo create` pushes the initial commit, `e403` prints the ready-to-run OIDC Trusted Publishing setup command:

```bash
npm trust github mqwire --repo ivoputzer/mqwire --file cd.yml --env npm --allow-publish --yes
```

---

## Programmatic ES2026 API

```js
import {
  openCache,
  syncCorpus,
  normalizeMoniker,
  assessSimilarity,
  scanCandidates,
  claimPackage
} from 'e403'

const db = await openCache()

// 1. Sync public unscoped corpus (no-op if < 7 days old)
await syncCorpus({ db })

// 2. Inspect normalization & stripped js/node/cli stems
console.log(normalizeMoniker('node-foo.js'))
// => { name: 'node-foo.js', lower: 'node-foo.js', valid: true, reason: null, normalized: 'nodefoojs', stems: ['foo', 'nodefoo', 'foojs'] }

// 3. Offline E403 moniker-similarity risk assessment
const risk = assessSimilarity('mq5', db)
// => { candidate: 'mq5', valid: true, normalized: 'mq5', risk: 'high', minDistance: 1, collisions: ['ms', 'qs', 'md5'] }

// 4. Batch check or generate + rate-limited live 404 verify
const candidates = await scanCandidates({
  db,
  pattern: '??wire',
  limit: 10,
  concurrency: 6
})
console.log(candidates)

// 5. Dry-run single-package claim plan
const plan = await claimPackage('mqwire', {
  db,
  owner: 'ivoputzer',
  workflows: true,
  dryRun: true
})
console.log(plan.steps)

db.close()
```

Full TypeScript declarations are bundled in [`index.d.ts`](./index.d.ts).

---

## Moniker-Similarity Risk Tiers

`e403` normalizes unscoped names by lowercasing, enforcing npm URL-safety (`1..214` chars, no leading `.` or `_`, not in `node:module` `builtinModules`), stripping punctuation (`-`, `_`, `.`), extracting delimited `js` / `node` / `cli` affix stems, and computing Damerau-Levenshtein distance (insertions, deletions, substitutions, adjacent transpositions) with digit/letter homoglyph equivalence (`0<->o`, `1<->l/i`, `5<->s`, `2<->z`):

| Risk Tier | Criteria | Example | Default Behavior |
| :--- | :--- | :--- | :--- |
| `invalid` | Violates npm length/character rules or collides with Node.js `builtinModules` (`fs`, `dgram`, `sqlite`, `tls`, etc.) | `dgram`, `.foo`, `@a/b` | Rejected offline (`0 ms`) |
| `blocked` | Exact punctuation-stripped match (`m-test` vs `m.test`) or stripped `js`/`node`/`cli` affix match (`foo-js` vs `foo`) | `m-test`, `node-express` | Filtered offline; refused by `claim` without `--force` |
| `high` | **2–3 chars**: distance `<= 1` to any 1–4 char package; **4 chars**: distance `<= 1` to existing packages | `mq5` (`md5`, `ms`, `qs`), `qos2` (`qos`) | Filtered offline; refused by `claim` without `--force` |
| `medium` | **5+ chars**: distance `<= 1` against short 3–5 char packages or full homoglyph swap | `m0cha`, `redi5` | Verified via HTTP probe with collision warning |
| `clear` | **4 chars** at distance `>= 2`; **5+ chars** with no short-package or stem collision | `mqwire`, `zp64`, `tz60`, `e403` | Verified via HTTP `404` probe and eligible for `claim` |

---

## Local SQLite Cache Architecture

By default, state is persisted in `~/.cache/e403/registry.sqlite` (override with `E403_CACHE_DIR=/custom/path` for isolated CI or test runs) with `PRAGMA journal_mode = WAL`:

- `known_packages(name TEXT PRIMARY KEY, normalized TEXT NOT NULL, length INTEGER NOT NULL)` — indexed on `normalized` and `length` for sub-millisecond range and affix queries.
- `probes(name TEXT PRIMARY KEY, status TEXT NOT NULL, http_code INTEGER, conflict_hint TEXT, checked_at INTEGER NOT NULL)` — caches `'free' | 'taken' | 'blocked_e403' | 'reserved_by_me' | 'invalid'` statuses so live HTTP checks and `E403` rejections are never repeated needlessly.
- `meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)` — tracks `last_sync_at`, `etag`, and `package_count`.

---

## Responsible Name Reservation

`e403` exists to prevent wasted engineering effort from late-stage `E403` blocks—**not** to hoard or squat unscoped monikers:

- `e403 claim` enforces a strict **single-package safety rail**: it accepts at most one explicit package name per invocation and refuses loops, wildcards, or batch publishing.
- Draft reservations publish `0.0.0-draft.0` under `--tag draft` immediately prior to creating the active GitHub repository and binding OIDC Trusted Publishing (`npm trust github`).
- Only claim a name you are actively building and shipping.

---

## License

[MIT](./LICENSE) © Ivo von Putzer Reibegg
