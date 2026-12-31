# `e403`
[![ci](https://img.shields.io/github/actions/workflow/status/ivoputzer/e403/ci.yml?style=flat-square&label=ci)](https://github.com/ivoputzer/e403/actions/workflows/ci.yml)
[![cd](https://img.shields.io/github/actions/workflow/status/ivoputzer/e403/cd.yml?style=flat-square&label=cd)](https://github.com/ivoputzer/e403/actions/workflows/cd.yml)
[![dependencies](https://img.shields.io/badge/dependencies-0-blue.svg?style=flat-square&colorB=44CC11)](package.json)
[![linter](https://img.shields.io/badge/style-neostandard-brightgreen.svg?style=flat-square)](https://github.com/neostandard/neostandard)
[![coverage](https://img.shields.io/coverallsCoverage/github/ivoputzer/e403?branch=main&style=flat-square)](https://coveralls.io/github/ivoputzer/e403?branch=main)
[![node](https://img.shields.io/badge/node-24%2B-blue.svg?style=flat-square)](https://nodejs.org/docs/latest-v24.x/api)
[![version](https://img.shields.io/npm/v/e403.svg?style=flat-square&colorB=007EC6)](https://www.npmjs.com/package/e403)
[![license](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square&colorB=007EC6)](https://spdx.org/licenses/MIT)

Zero-dependency npm package-name availability scanner, offline `E403` moniker-similarity predictor, `node:sqlite` probe cache, and publish-first `0.0.0-draft.0` bootstrapper.

## Why `e403` Exists

You pick a short unscoped name for a new package. `npm view mq5` returns `404 Not Found`. `npm publish --dry-run` builds the tarball and exits `0`.

So you write the library around that name: exports, CLI flags, tests, docs, CI workflows, and a fresh GitHub repository. Then you run `npm publish` at the finish line and get blocked:

```text
npm error code E403
npm error 403 403 Forbidden - PUT https://registry.npmjs.org/mq5 - Package name too similar to existing packages mqtt,mz,ms,mv,mri,msw,md5,mem,qs,q
```

Three registry quirks turn a `404` into days of wasted work:

1. `npm view <name>` only checks exact existence. npm runs a separate anti-typosquatting moniker filter during `PUT` that rejects unscoped names too close in edit distance, punctuation, or digit/letter lookalikes to existing packages.
2. `npm publish --dry-run` validates local tarball structure only and never talks to the server-side moniker check.
3. npm Support will not manually override automated similarity `E403` rejections on unscoped names without a registered trademark claim. You end up renaming imports, binaries, badges, and repositories from scratch.

`e403` inverts that order so poisoned names fail in milliseconds instead of weeks. It streams the public unscoped npm name list once into `~/.cache/e403/registry.sqlite`, screens candidates offline for punctuation, `js`/`node`/`cli` affix, Damerau-Levenshtein, and homoglyph collisions, and caches live HTTP `404` checks so no name is probed twice within its TTL.

When you are ready to reserve a single chosen name, `e403 claim <name>` runs `npm publish --access public --tag draft` (`0.0.0-draft.0`) *before* initializing Git or calling `gh repo create`. If npm rejects the name with `E403`, `e403` parses the colliding package list from stderr, caches `blocked_e403` in SQLite, removes the temporary scaffold, and aborts before creating an orphan GitHub repo.

## Install & CLI Usage

Requires Node.js `>= 24.0.0` (built on `node:sqlite`, Web Streams, `fetch`, and `node:util` `parseArgs` with zero runtime dependencies).

```sh
npm install -g e403
# or run directly:
npx e403 --help
```

### Sync the unscoped registry corpus

Streams `package/names.json` directly from the `all-the-package-names` npm registry tarball (falling back to GitHub LFS media if needed) via Web Streams and a zero-dependency USTAR reader into SQLite with constant memory across 3M+ names. Live progress renders on a single overwriting `stderr` status line in interactive terminals (pass `-q` / `--quiet` to silence it). Skips network downloads while the cache is under 7 days old unless `--force` is set:

```sh
e403 sync
e403 sync --force
e403 sync --quiet
e403 sync --source https://media.githubusercontent.com/media/nice-registry/all-the-package-names/master/names.json
```

### Check explicit candidates

Screens names against Node.js `builtinModules`, cached SQLite `known_packages` and `probes`, offline similarity rules, and live HTTP `404` probes (auto-syncing the corpus to `stderr` on first run unless `--no-sync` is passed):

```sh
e403 check mq5 qos2 m-test dgram mqwire mq37 bu69
e403 check mqwire mq37 --json
e403 check mqwire --no-sync
```

Example output against the full 2.85M-package corpus (the collision column shows the first 8 matches):

```text
NAME    STATUS        RISK     DIST  COLLISIONS / HINT
mq5     blocked_e403  high     1     m5,mq,ms,q5,qs,aqs,cqs,dqs
qos2    blocked_e403  high     1     os2,qos,qoz,qs2,qsz,pos2,qzsz,g05-2
m-test  taken         blocked  0     m-test,m.test,mtest,mtest-cli,node_m_test
dgram   invalid       invalid  -     Package name "dgram" conflicts with a Node.js core module or reserved name
mqwire  free          clear    1     -
mq37    free          clear    2     -
bu69    free          clear    2     -
```

### Scan generated short or patterned names

Preloads short-stem SQLite length buckets into memory once and screens 2 to 6 character names, readable CVCV/CVCC stems, or glob patterns (`?` letter/alnum, `#` digit, `[a-z]` class, `*` wildcard):

```sh
# 4-character pronounceable names
e403 scan --length 4 --pronounceable --limit 25

# 6-character "*wire" candidates
e403 scan --pattern "??wire" --limit 20

# Prefixed or suffixed protocol names
e403 scan --prefix "mlx-" --length 6 --charset alnum
e403 scan --suffix "wire" --limit 15 --json
```

### Claim a single chosen package

Preview the full plan without writing files or touching npm and GitHub:

```sh
e403 claim mqwire --owner ivoputzer --desc "Zero-dependency wire framing" --workflows --dry-run
```

Publish `0.0.0-draft.0` under `--tag draft` first, then initialize Git and create the GitHub repository (interactive terminals inherit `stdin`/`stdout` for npm browser WebAuthn login, or pass `--otp <code>` for TOTP):

```sh
e403 claim mqwire --desc "Zero-dependency wire framing" --visibility public --workflows
e403 claim mqwire --otp 123456 --workflows

# Local scaffold only (no git init, no GitHub repo, no homepage/bugs/repository in package.json)
e403 claim mqwire --no-repo --path ~/projects/mqwire

# Pure npm reservation (ephemeral temp directory removed after publish; implies --no-repo)
e403 claim mqwire --no-fs

# Override author metadata (defaults to git config user.name and user.email; --url applies to package.json only)
e403 claim mqwire --author "Jane Doe" --email jane@example.com --url https://example.com
```

Once the draft package and repository are live, `e403` prints the OIDC Trusted Publishing command:

```sh
npm trust github mqwire --repo ivoputzer/mqwire --file cd.yml --env npm --allow-publish --yes
```

## Programmatic ESM API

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

await syncCorpus({ db })

console.log(normalizeMoniker('node-foo.js'))
// => { name: 'node-foo.js', lower: 'node-foo.js', valid: true, reason: null, normalized: 'nodefoojs', stems: ['foo', 'nodefoo', 'foojs'] }

const risk = assessSimilarity('mq5', db)
// => { candidate: 'mq5', valid: true, normalized: 'mq5', risk: 'high', minDistance: 1, collisions: ['m5', 'mq', 'ms', 'q5', 'qs', ...] }

const candidates = await scanCandidates({
  db,
  pattern: '??wire',
  limit: 10,
  concurrency: 6
})
console.log(candidates)

const plan = await claimPackage('mqwire', {
  db,
  owner: 'ivoputzer',
  workflows: true,
  dryRun: true
})
console.log(plan.steps)

db.close()
```

TypeScript declarations are included in [`index.d.ts`](./index.d.ts).

## Similarity Risk Tiers

`e403` lowercases candidates, checks npm naming rules (`1..214` URL-safe characters, no leading `.` or `_`, not in `node:module` `builtinModules`), strips `-`, `_`, and `.`, extracts delimited `js`, `node`, and `cli` stems, and computes Damerau-Levenshtein distance with digit/letter lookalikes (`0<->o`, `1<->l/i`, `5<->s`, `2<->z`):

| Risk | Criteria | Examples | Default Behavior |
| :--- | :--- | :--- | :--- |
| `invalid` | Breaks npm character/length rules or matches a Node.js core module (`fs`, `dgram`, `sqlite`, `tls`) | `dgram`, `.foo`, `@a/b` | Rejected offline (`0 ms`) |
| `blocked` | Exact punctuation-stripped match (`m-test` vs `m.test`) or stripped `js`/`node`/`cli` stem match (`foo-js` vs `foo`) | `m-test`, `node-express` | Filtered offline; refused by `claim` without `--force` |
| `high` | 2 to 3 chars at distance `<= 1` to any 1 to 4 char package; 4 chars at distance `<= 1` to existing packages | `mq5` (`ms`, `qs`, `md5`), `qos2` (`qos`, `os2`) | Filtered offline; refused by `claim` without `--force` |
| `medium` | 5+ chars at distance `<= 1` against 3 to 5 char packages or full homoglyph swap | `m0cha`, `redi5` | Probed via HTTP with collision hint |
| `clear` | 4 chars at distance `>= 2`; 5+ chars without short-package or stem collisions | `mqwire`, `mq37`, `bu69` | Probed via HTTP `404` and eligible for `claim` |

## Local SQLite Cache

State lives in `~/.cache/e403/registry.sqlite` (`PRAGMA journal_mode = WAL`, overridable via `E403_CACHE_DIR` for isolated CI or test runs):

- `known_packages(name TEXT PRIMARY KEY, normalized TEXT NOT NULL, length INTEGER NOT NULL)` indexed on `normalized` and `length` for fast range and stem lookups.
- `probes(name TEXT PRIMARY KEY, status TEXT NOT NULL, http_code INTEGER, conflict_hint TEXT, checked_at INTEGER NOT NULL)` caching `'free' | 'taken' | 'blocked_e403' | 'reserved_by_me' | 'invalid'` results.
- `meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)` storing `last_sync_at`, `etag`, and `package_count`.

## Responsible Reservation

`e403 claim` accepts strictly one explicit package name per invocation and refuses wildcards, lists, or loops. By default it publishes `0.0.0-draft.0` under `--tag draft` right before creating the GitHub repository and printing the OIDC Trusted Publishing command; `--no-repo` and `--no-fs` reserve the npm name alone. Only claim a moniker you are actively building and shipping.

## License

[MIT](./LICENSE)
