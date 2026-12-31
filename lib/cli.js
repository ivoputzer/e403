import { parseArgs } from 'node:util'
import { countKnownPackages, getMeta, openCache } from './cache.js'
import { claimPackage } from './claim.js'
import { scanCandidates } from './scan.js'
import { createSpinner } from './spinner.js'
import { DEFAULT_MIN_PACKAGES, syncCorpus } from './sync.js'

export const VERSION = '0.2.2'

const HELP_TEXT = `e403 v${VERSION} — npm package-name availability scanner & E403 collision predictor

Usage:
  e403 sync [--force] [--source <url>] [--quiet] [--json]
  e403 check <name...> [--include-risky] [--force] [--no-sync] [--source <url>] [--concurrency <n>] [--quiet] [--json]
  e403 scan [--pattern <glob> | --length <2..6> --pronounceable] [--prefix <str>] [--suffix <str>]
            [--charset <alpha|alnum|pronounceable>] [--limit <n>] [--concurrency <n>]
            [--include-risky] [--force] [--no-sync] [--source <url>] [--quiet] [--json]
  e403 claim <name> [--owner <owner>] [--desc <text>] [--visibility <public|private>] [--otp <code>]
             [--author <name>] [--email <email>] [--url <url>] [--path <dir>] [--no-repo] [--no-fs]
             [--workflows] [--force] [--dry-run] [--quiet] [--json]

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
  --author <name>    Package author name (defaults to git config user.name)
  --email <email>    Package author email (defaults to git config user.email)
  --url <url>        Package author URL (package.json author field only)
  --path <dir>       Target directory for the local scaffold (default: ./<name>)
  --no-repo          Skip git init, gh repo create, and homepage/bugs/repository fields
  --no-fs            Use an ephemeral temp directory (deleted after publish); implies --no-repo
  --otp <code>       One-time password for npm 2FA (interactive TTY also supports browser WebAuthn)
  --workflows        Include codin-gg/.github ci.yml & cd.yml workflows in scaffold
  --dry-run          Print claim execution plan without writing files or publishing
  -q, --quiet        Suppress stderr progress spinner and sync diagnostics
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

export function formatSyncProgress (p) {
  if (p.phase === 'resolving') {
    return 'resolving all-the-package-names tarball...'
  }
  if (p.phase === 'indexing') {
    return 'swapping sqlite corpus index...'
  }
  const count = Number(p.packages ?? p.inserted ?? 0).toLocaleString('en-US')
  const mb = ((Number(p.bytes ?? 0)) / (1024 * 1024)).toFixed(1)
  return `syncing corpus: ${count} packages (${mb} MB)`
}

export function formatScanProgress (p) {
  if (p.mode === 'check') {
    const denom = p.pendingTotal || p.total
    const suffix = p.current ? `: ${p.current}` : ''
    return `checking ${p.total} names (${p.probed}/${denom} probed${suffix})...`
  }
  if (p.phase === 'preloading') {
    return 'preloading sqlite moniker index...'
  }
  const screened = Number(p.screened ?? 0).toLocaleString('en-US')
  const suffix = p.current ? ` (probing ${p.current}...)` : ''
  return `scanning: ${screened} screened, ${p.probed} probed, ${p.free}/${p.limit} free${suffix}`
}

export function formatClaimProgress (p) {
  if (p.phase === 'publishing') {
    return 'publishing 0.0.0-draft.0 to npm (--tag draft)...'
  }
  if (p.phase === 'creating_repo') {
    return 'creating github repository...'
  }
  return `checking ${p.name} availability and similarity...`
}

async function ensureCorpusReady (
  db,
  sharedOpts,
  { noSync, sourceUrl, minPackages, quiet, spinner, writeErr }
) {
  if (noSync) return
  const currentCount = countKnownPackages(db)
  const metaCount = Number(getMeta(db, 'package_count') ?? 0)
  if (currentCount >= minPackages && metaCount >= minPackages) {
    return
  }
  if (!spinner.enabled && !quiet) {
    writeErr(
      `Corpus cache has ${currentCount} packages (< ${minPackages}); syncing registry corpus...`
    )
  }
  const syncResult = await syncCorpus({
    ...sharedOpts,
    db,
    minPackages,
    sourceUrl,
    onProgress: p => spinner.update(formatSyncProgress(p))
  })
  if (!spinner.enabled && !quiet) {
    writeErr(`Synced ${syncResult.packageCount} unscoped packages.`)
  }
}

export async function runCli (argv = process.argv.slice(2), deps = {}) {
  const writeOut = deps.stdout ?? (line => process.stdout.write(`${line}\n`))
  const writeErr = deps.stderr ?? (line => process.stderr.write(`${line}\n`))
  const minPackages = deps.minPackages ?? DEFAULT_MIN_PACKAGES
  const stderrStream = deps.stderrStream ?? process.stderr

  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        quiet: { type: 'boolean', short: 'q', default: false },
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
        author: { type: 'string' },
        email: { type: 'string' },
        url: { type: 'string' },
        path: { type: 'string' },
        'no-repo': { type: 'boolean', default: false },
        'no-fs': { type: 'boolean', default: false },
        otp: { type: 'string' },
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
    using spinner = createSpinner({
      stream: stderrStream,
      quiet: values.quiet,
      ci: deps.ci
    })

    if (command === 'sync') {
      const result = await syncCorpus({
        ...sharedOpts,
        force: values.force,
        minPackages,
        sourceUrl,
        onProgress: p => spinner.update(formatSyncProgress(p))
      })
      spinner.stop()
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
        spinner.stop()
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
          quiet: values.quiet,
          spinner,
          writeErr
        })
        const results = await scanCandidates({
          ...sharedOpts,
          db,
          candidates: rest,
          ...(limit !== undefined ? { limit } : {}),
          concurrency,
          includeRisky: values['include-risky'],
          force: values.force,
          onProgress: p => spinner.update(formatScanProgress(p))
        })
        spinner.stop()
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
          quiet: values.quiet,
          spinner,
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
          force: values.force,
          onProgress: p => spinner.update(formatScanProgress(p))
        })
        spinner.stop()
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
        spinner.stop()
        writeErr('Error: "e403 claim" accepts strictly ONE explicit package name per invocation.')
        return 1
      }
      const result = await claimPackage(rest[0], {
        ...sharedOpts,
        owner: values.owner,
        org: values.org,
        desc: values.desc,
        visibility: values.visibility || 'public',
        author: values.author,
        email: values.email,
        url: values.url,
        targetPath: values.path,
        noRepo: values['no-repo'],
        noFs: values['no-fs'],
        otp: values.otp,
        quiet: values.quiet,
        interactive: deps.interactive,
        stderrStream,
        workflows: values.workflows,
        force: values.force,
        dryRun: values['dry-run'],
        cwd: deps.cwd,
        execFileImpl: deps.execFileImpl,
        spawnImpl: deps.spawnImpl,
        onProgress: p => {
          if (p.phase === 'publishing') {
            spinner.stop()
          } else {
            spinner.update(formatClaimProgress(p))
          }
        }
      })
      spinner.stop()

      if (values.json) {
        writeOut(JSON.stringify(result, null, 2))
      } else if (result.dryRun) {
        const label = result.owner ? `${result.owner}/${result.name}` : result.name
        writeOut(`Dry run for ${label} (risk: ${result.similarity.risk}):`)
        result.steps.forEach((step, idx) => {
          writeOut(`  ${idx + 1}. ${step}`)
        })
      } else if (!result.repo) {
        if (result.noFs) {
          writeOut(`Claimed ${result.name}@0.0.0-draft.0 (no repo, temporary scaffold removed).`)
        } else {
          writeOut(`Claimed ${result.name}@0.0.0-draft.0 in ${result.targetDir} (no repo created).`)
        }
      } else {
        writeOut(`Claimed ${result.name}@0.0.0-draft.0 and created https://github.com/${result.owner}/${result.name}`)
        writeOut(`Configure OIDC Trusted Publishing:\n  ${result.trustCommand}`)
      }
      return 0
    }

    spinner.stop()
    writeErr(`Error: Unknown command "${command}". Run "e403 --help" for usage.`)
    return 1
  } catch (err) {
    writeErr(`Error: ${err.message}`)
    return 1
  }
}
