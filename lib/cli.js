import { parseArgs } from 'node:util'
import { countKnownPackages, getMeta, openCache } from './cache.js'
import { claimPackage } from './claim.js'
import { scanCandidates } from './scan.js'
import { DEFAULT_MIN_PACKAGES, syncCorpus } from './sync.js'

export const VERSION = '0.1.1'

const HELP_TEXT = `e403 v${VERSION} — npm package-name availability scanner & E403 collision predictor

Usage:
  e403 sync [--force] [--source <url>] [--json]
  e403 check <name...> [--include-risky] [--force] [--no-sync] [--source <url>] [--concurrency <n>] [--json]
  e403 scan [--pattern <glob> | --length <2..6> --pronounceable] [--prefix <str>] [--suffix <str>]
            [--charset <alpha|alnum|pronounceable>] [--limit <n>] [--concurrency <n>]
            [--include-risky] [--force] [--no-sync] [--source <url>] [--json]
  e403 claim <name> [--owner <owner>] [--desc <text>] [--visibility <public|private>]
             [--workflows] [--force] [--dry-run] [--json]

Options:
  --force            Bypass cache TTL or override high/blocked similarity warning on claim
  --source <url>     Custom corpus URL (.tgz, .json.gz, .json, NDJSON, or packument URL)
  --no-sync          Skip automatic corpus sync when local cache is empty or incomplete
  --include-risky    Include high/blocked E403 collision candidates in live probes
  --pattern <glob>   Candidate pattern using ?, #, [a-z], or * (e.g. "??wire")
  --prefix <str>     Candidate prefix (e.g. "mlx-")
  --suffix <str>     Candidate suffix (e.g. "wire")
  --length <2..6>    Candidate length for generated names (default: 4)
  --charset <mode>   Generator charset: alpha | alnum | pronounceable (default: alpha)
  --pronounceable    Shorthand for --charset pronounceable
  --limit <n>        Maximum candidates to return (default: 50)
  --concurrency <n>  Max concurrent registry checks (default: 6)
  --owner <owner>    GitHub user or organization (defaults to authenticated gh user)
  --desc <text>      Package description for 0.0.0-draft.0 scaffold
  --visibility <v>   GitHub repository visibility: public | private (default: public)
  --workflows        Include codin-gg/.github ci.yml & cd.yml workflows in scaffold
  --dry-run          Print claim execution plan without writing files or publishing
  --json             Emit machine-readable JSON output
  -h, --help         Show this help text
  -v, --version      Print version
`

function formatCandidateTable (rows) {
  if (rows.length === 0) {
    return 'No matching candidates found.'
  }
  const headers = ['NAME', 'STATUS', 'RISK', 'DIST', 'COLLISIONS / HINT']
  const body = rows.map(row => [
    row.candidate,
    row.status,
    row.risk,
    row.minDistance === null || row.minDistance === undefined ? '-' : String(row.minDistance),
    row.collisions?.length > 0
      ? row.collisions.slice(0, 8).join(',')
      : (row.conflictHint ?? '-')
  ])

  const widths = headers.map((h, col) =>
    Math.max(h.length, ...body.map(r => r[col].length))
  )

  const renderRow = cols =>
    cols.map((val, col) => (col === cols.length - 1 ? val : val.padEnd(widths[col]))).join('  ')

  return [renderRow(headers), ...body.map(renderRow)].join('\n')
}

async function ensureCorpusReady (db, sharedOpts, { noSync, sourceUrl, minPackages, writeErr }) {
  if (noSync) return
  const currentCount = countKnownPackages(db)
  const metaCount = Number(getMeta(db, 'package_count') ?? 0)
  if (currentCount >= minPackages && metaCount >= minPackages) {
    return
  }
  writeErr(
    `Corpus cache has ${currentCount} packages (< ${minPackages}); syncing registry corpus...`
  )
  const syncResult = await syncCorpus({
    ...sharedOpts,
    db,
    minPackages,
    sourceUrl
  })
  writeErr(`Synced ${syncResult.packageCount} unscoped packages.`)
}

export async function runCli (argv = process.argv.slice(2), deps = {}) {
  const writeOut = deps.stdout ?? (line => process.stdout.write(`${line}\n`))
  const writeErr = deps.stderr ?? (line => process.stderr.write(`${line}\n`))
  const minPackages = deps.minPackages ?? DEFAULT_MIN_PACKAGES

  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        force: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        source: { type: 'string' },
        'no-sync': { type: 'boolean', default: false },
        pattern: { type: 'string' },
        prefix: { type: 'string' },
        suffix: { type: 'string' },
        length: { type: 'string' },
        charset: { type: 'string' },
        pronounceable: { type: 'boolean', default: false },
        limit: { type: 'string' },
        concurrency: { type: 'string' },
        'include-risky': { type: 'boolean', default: false },
        owner: { type: 'string' },
        org: { type: 'string' },
        desc: { type: 'string' },
        visibility: { type: 'string' },
        workflows: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false }
      }
    })
  } catch (err) {
    writeErr(`Error: ${err.message}`)
    return 1
  }

  const { values, positionals } = parsed

  if (values.version) {
    writeOut(VERSION)
    return 0
  }

  const command = positionals[0]
  if (values.help || !command || command === 'help') {
    writeOut(HELP_TEXT.trimEnd())
    return 0
  }

  const rest = positionals.slice(1)
  const sharedOpts = {
    db: deps.db,
    cacheDir: deps.cacheDir,
    dbPath: deps.dbPath,
    fetchImpl: deps.fetchImpl,
    registryUrl: deps.registryUrl,
    sleepImpl: deps.sleepImpl,
    now: deps.now
  }
  const sourceUrl = values.source || deps.sourceUrl

  try {
    if (command === 'sync') {
      const result = await syncCorpus({
        ...sharedOpts,
        force: values.force,
        minPackages,
        sourceUrl
      })
      if (values.json) {
        writeOut(JSON.stringify(result, null, 2))
      } else if (result.skipped) {
        const why = result.notModified ? '304 Not Modified' : 'cache is fresh'
        writeOut(`Corpus sync skipped (${why}): ${result.packageCount} unscoped packages cached.`)
      } else {
        writeOut(`Synced ${result.inserted} packages (${result.packageCount} total cached).`)
      }
      return 0
    }

    if (command === 'check') {
      if (rest.length === 0) {
        writeErr('Error: "e403 check" requires at least one package name.')
        return 1
      }
      const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : 6
      const limit = values.limit !== undefined ? Number(values.limit) : undefined
      const ownsDb = !sharedOpts.db
      const db = sharedOpts.db ?? (await openCache(sharedOpts))
      try {
        await ensureCorpusReady(db, sharedOpts, {
          noSync: values['no-sync'],
          sourceUrl,
          minPackages,
          writeErr
        })
        const results = await scanCandidates({
          ...sharedOpts,
          db,
          candidates: rest,
          ...(limit !== undefined ? { limit } : {}),
          concurrency,
          includeRisky: values['include-risky'],
          force: values.force
        })
        if (values.json) {
          writeOut(JSON.stringify(results, null, 2))
        } else {
          writeOut(formatCandidateTable(results))
        }
        return 0
      } finally {
        if (ownsDb) db.close()
      }
    }

    if (command === 'scan') {
      const limit = values.limit !== undefined ? Number(values.limit) : 50
      const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : 6
      const length = values.length !== undefined ? Number(values.length) : undefined
      const ownsDb = !sharedOpts.db
      const db = sharedOpts.db ?? (await openCache(sharedOpts))
      try {
        await ensureCorpusReady(db, sharedOpts, {
          noSync: values['no-sync'],
          sourceUrl,
          minPackages,
          writeErr
        })
        const results = await scanCandidates({
          ...sharedOpts,
          db,
          pattern: values.pattern,
          prefix: values.prefix,
          suffix: values.suffix,
          length,
          charset: values.charset,
          pronounceable: values.pronounceable,
          limit,
          concurrency,
          includeRisky: values['include-risky'],
          force: values.force
        })
        if (values.json) {
          writeOut(JSON.stringify(results, null, 2))
        } else {
          writeOut(formatCandidateTable(results))
        }
        return 0
      } finally {
        if (ownsDb) db.close()
      }
    }

    if (command === 'claim') {
      if (rest.length !== 1) {
        writeErr('Error: "e403 claim" accepts strictly ONE explicit package name per invocation.')
        return 1
      }
      const result = await claimPackage(rest[0], {
        ...sharedOpts,
        owner: values.owner,
        org: values.org,
        desc: values.desc,
        visibility: values.visibility || 'public',
        workflows: values.workflows,
        force: values.force,
        dryRun: values['dry-run'],
        cwd: deps.cwd,
        execFileImpl: deps.execFileImpl
      })

      if (values.json) {
        writeOut(JSON.stringify(result, null, 2))
      } else if (result.dryRun) {
        writeOut(`Dry run for ${result.owner}/${result.name} (risk: ${result.similarity.risk}):`)
        result.steps.forEach((step, idx) => {
          writeOut(`  ${idx + 1}. ${step}`)
        })
      } else {
        writeOut(`Claimed ${result.name}@0.0.0-draft.0 and created https://github.com/${result.owner}/${result.name}`)
        writeOut(`Configure OIDC Trusted Publishing:\n  ${result.trustCommand}`)
      }
      return 0
    }

    writeErr(`Error: Unknown command "${command}". Run "e403 --help" for usage.`)
    return 1
  } catch (err) {
    writeErr(`Error: ${err.message}`)
    return 1
  }
}
