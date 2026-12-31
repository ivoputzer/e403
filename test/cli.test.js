import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { promisify } from 'node:util'
import e403Default, {
  VERSION,
  formatClaimProgress,
  insertKnownPackages,
  openCache,
  runCli,
  setMeta
} from '../index.js'

const execFileAsync = promisify(execFile)

function createMockSpawn (onSpawn) {
  return (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = opts?.stdio?.[1] === 'pipe' ? new EventEmitter() : null
    child.stderr = opts?.stdio?.[2] === 'pipe' ? new EventEmitter() : null
    queueMicrotask(() => onSpawn({ cmd, args, opts, child }))
    return child
  }
}

function createIo () {
  const out = []
  const err = []
  return {
    out,
    err,
    stdout: line => out.push(line),
    stderr: line => err.push(line)
  }
}

describe('CLI subcommands & binary entrypoint', () => {
  let tmpDir
  let workDir

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e403-cli-cache-'))
    workDir = await mkdtemp(path.join(os.tmpdir(), 'e403-cli-work-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  })

  it('handles --version, --help, default export, and argument validation errors', async () => {
    assert.equal(e403Default.VERSION, VERSION)
    assert.equal(VERSION, '0.2.2')
    assert.match(formatClaimProgress({ phase: 'publishing', name: 'x' }), /publishing/)

    const vIo = createIo()
    assert.equal(await runCli(['--version'], vIo), 0)
    assert.deepEqual(vIo.out, [VERSION])

    const hIo = createIo()
    assert.equal(await runCli(['--help'], hIo), 0)
    assert.match(hIo.out.join('\n'), /--no-sync/)

    const badFlagIo = createIo()
    assert.equal(await runCli(['--not-a-real-flag'], badFlagIo), 1)
    assert.match(badFlagIo.err[0], /Error:/)

    const unknownCmdIo = createIo()
    assert.equal(await runCli(['bogus'], unknownCmdIo), 1)
    assert.match(unknownCmdIo.err[0], /Unknown command/)

    const binPath = path.resolve('bin/e403.js')
    const { stdout } = await execFileAsync(process.execPath, [binPath, '--version'])
    assert.equal(stdout.trim(), VERSION)

    await assert.rejects(() => execFileAsync(process.execPath, [binPath, 'bogus']))
  })

  it('auto-syncs empty or v0.1.0-corrupt caches during check while keeping --json stdout pure', async () => {
    const db = await openCache({ cacheDir: tmpDir })
    db.exec(`
      INSERT INTO known_packages (name, normalized, length) VALUES
        ('oid sha256:050da6', 'oidsha256050da6', 15),
        ('size 127280539', 'size127280539', 13);
    `)
    setMeta(db, 'last_sync_at', 1000)
    setMeta(db, 'package_count', 2)
    db.close()

    // With --no-sync, skips corpus download even when below minPackages
    const noSyncIo = createIo()
    assert.equal(
      await runCli(['check', 'mq5', '--no-sync', '--json'], {
        ...noSyncIo,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.equal(noSyncIo.err.length, 0)
    assert.equal(JSON.parse(noSyncIo.out.join('\n'))[0].risk, 'clear')

    // Without --no-sync, auto-heals corpus, logs diagnostics to stderr, and emits pure JSON on stdout
    const autoSyncIo = createIo()
    const corpusUrl = 'https://example.test/corpus.json'
    assert.equal(
      await runCli(['check', 'mq5', 'mqwire', '--source', corpusUrl, '--json'], {
        ...autoSyncIo,
        cacheDir: tmpDir,
        minPackages: 5,
        now: 1200,
        fetchImpl: async url => {
          if (url === corpusUrl) {
            return {
              ok: true,
              status: 200,
              headers: new Headers({ etag: '"healed"' }),
              body: new ReadableStream({
                start (c) {
                  c.enqueue(new TextEncoder().encode('["mqtt","md5","ms","qs","q","qos"]'))
                  c.close()
                }
              })
            }
          }
          return { status: 404, headers: new Headers() }
        }
      }),
      0
    )

    assert.match(autoSyncIo.err.join('\n'), /syncing registry corpus/)
    assert.match(autoSyncIo.err.join('\n'), /Synced 6 unscoped packages/)

    const parsed = JSON.parse(autoSyncIo.out.join('\n'))
    assert.equal(parsed[0].candidate, 'mq5')
    assert.equal(parsed[0].risk, 'high')
    assert.equal(parsed[0].status, 'blocked_e403')
    assert.equal(parsed[1].candidate, 'mqwire')
    assert.equal(parsed[1].risk, 'clear')
    assert.equal(parsed[1].status, 'free')
  })

  it('executes sync, check, scan, and claim commands in text and --json formats', async () => {
    const corpusUrl = 'https://example.test/names.json'

    // 1. sync
    const syncIo = createIo()
    const syncCode = await runCli(['sync', '--source', corpusUrl], {
      ...syncIo,
      cacheDir: tmpDir,
      minPackages: 5,
      now: 1000,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"e1"' }),
        body: new ReadableStream({
          start (c) {
            c.enqueue(new TextEncoder().encode('["mqtt","md5","ms","qs","q","qos","m.test"]'))
            c.close()
          }
        })
      })
    })
    assert.equal(syncCode, 0)
    assert.match(syncIo.out[0], /Synced 7 packages/)

    // Fresh sync skip + --json sync
    const skipIo = createIo()
    assert.equal(
      await runCli(['sync', '--source', corpusUrl], {
        ...skipIo,
        cacheDir: tmpDir,
        minPackages: 5,
        now: 2000
      }),
      0
    )
    assert.match(skipIo.out[0], /skipped \(cache is fresh\)/)

    const jsonSyncIo = createIo()
    assert.equal(
      await runCli(['sync', '--source', corpusUrl, '--json'], {
        ...jsonSyncIo,
        cacheDir: tmpDir,
        minPackages: 5,
        now: 1000 + 9 * 24 * 60 * 60 * 1000,
        fetchImpl: async () => ({ ok: false, status: 304, headers: new Headers() })
      }),
      0
    )
    assert.equal(JSON.parse(jsonSyncIo.out.join('\n')).notModified, true)

    // 2. check
    const missingCheckIo = createIo()
    assert.equal(await runCli(['check'], missingCheckIo), 1)

    const checkIo = createIo()
    assert.equal(
      await runCli(['check', 'mq5', 'qos2', 'm-test', 'dgram', 'mqwire'], {
        ...checkIo,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    const table = checkIo.out.join('\n')
    assert.match(table, /NAME\s+STATUS\s+RISK/)
    assert.match(table, /mq5\s+blocked_e403\s+high/)
    assert.match(table, /mqwire\s+free\s+clear/)

    const checkJsonIo = createIo()
    assert.equal(
      await runCli(['check', 'zp64', '--limit', '1', '--json'], {
        ...checkJsonIo,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    const parsedCheck = JSON.parse(checkJsonIo.out.join('\n'))
    assert.equal(parsedCheck[0].candidate, 'zp64')
    assert.equal(parsedCheck[0].status, 'free')

    // 3. scan
    const scanIo = createIo()
    assert.equal(
      await runCli(['scan', '--pattern', '??wire', '--limit', '3'], {
        ...scanIo,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.match(scanIo.out.join('\n'), /wire/)

    const emptyScanIo = createIo()
    assert.equal(
      await runCli(['scan', '--pattern', 'm-test', '--limit', '1'], {
        ...emptyScanIo,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.match(emptyScanIo.out[0], /No matching candidates/)

    const scanJsonIo = createIo()
    assert.equal(
      await runCli(['scan', '--length', '4', '--pronounceable', '--limit', '2', '--json'], {
        ...scanJsonIo,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.equal(JSON.parse(scanJsonIo.out.join('\n')).length, 2)

    // 4. claim
    const multiClaimIo = createIo()
    assert.equal(await runCli(['claim', 'pkg1', 'pkg2'], multiClaimIo), 1)
    assert.match(multiClaimIo.err[0], /strictly ONE/)

    const dryClaimIo = createIo()
    assert.equal(
      await runCli(['claim', 'tz60', '--owner', 'ivoputzer', '--dry-run'], {
        ...dryClaimIo,
        cacheDir: tmpDir,
        cwd: workDir,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.match(dryClaimIo.out.join('\n'), /Dry run for ivoputzer\/tz60/)

    const liveClaimIo = createIo()
    assert.equal(
      await runCli(['claim', 'tz60', '--owner', 'ivoputzer', '--workflows', '--quiet'], {
        ...liveClaimIo,
        cacheDir: tmpDir,
        cwd: workDir,
        interactive: false,
        fetchImpl: async () => ({ status: 404, headers: new Headers() }),
        execFileImpl: async () => ({ stdout: '', stderr: '' }),
        spawnImpl: createMockSpawn(({ child }) => {
          child.emit('close', 0, null)
        })
      }),
      0
    )
    assert.match(liveClaimIo.out.join('\n'), /npm trust github tz60/)

    const jsonClaimIo = createIo()
    const db = await openCache({ cacheDir: tmpDir })
    insertKnownPackages(db, ['taken-cli'])
    db.close()

    const failClaimIo = createIo()
    assert.equal(
      await runCli(['claim', 'taken-cli', '--owner', 'ivoputzer'], {
        ...failClaimIo,
        cacheDir: tmpDir,
        cwd: workDir
      }),
      1
    )
    assert.match(failClaimIo.err[0], /already taken/)

    assert.equal(
      await runCli(['claim', 'e403x', '--owner', 'ivoputzer', '--dry-run', '--json'], {
        ...jsonClaimIo,
        cacheDir: tmpDir,
        cwd: workDir,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.equal(JSON.parse(jsonClaimIo.out.join('\n')).dryRun, true)

    // 5. TTY stderr spinner across sync, check, scan, and claim vs --quiet with --json stdout purity
    const ttyChunks = []
    const ttyStream = {
      isTTY: true,
      columns: 72,
      write (s) {
        ttyChunks.push(s)
      }
    }
    const ttyOpts = {
      stderrStream: ttyStream,
      ci: false,
      cacheDir: tmpDir,
      cwd: workDir,
      minPackages: 5
    }

    const ttySyncIo = createIo()
    assert.equal(
      await runCli(['sync', '--force', '--source', corpusUrl, '--json'], {
        ...ttySyncIo,
        ...ttyOpts,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"e2"' }),
          body: new ReadableStream({
            start (c) {
              c.enqueue(new TextEncoder().encode('["mqtt","md5","ms","qs","q","qos","m.test"]'))
              c.close()
            }
          })
        })
      }),
      0
    )
    // 7 streamed + 1 preserved reserved_by_me ('tz60') = 8
    assert.equal(JSON.parse(ttySyncIo.out.join('\n')).packageCount, 8)

    const ttyCheckIo = createIo()
    assert.equal(
      await runCli(['check', 'zp65', '--json'], {
        ...ttyCheckIo,
        ...ttyOpts,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.equal(JSON.parse(ttyCheckIo.out.join('\n'))[0].status, 'free')

    const ttyJsonIo = createIo()
    assert.equal(
      await runCli(['scan', '--pattern', '??wire', '--limit', '2', '--force', '--json'], {
        ...ttyJsonIo,
        ...ttyOpts,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.equal(JSON.parse(ttyJsonIo.out.join('\n')).length, 2)

    let spinnerClearedBeforePublish = false
    let capturedClaimArgs = null
    let capturedClaimStdio = null

    const ttyClaimIo = createIo()
    assert.equal(
      await runCli(['claim', 'kx92', '--owner', 'ivoputzer', '--otp', '123456', '--json'], {
        ...ttyClaimIo,
        ...ttyOpts,
        interactive: true,
        fetchImpl: async () => ({ status: 404, headers: new Headers() }),
        execFileImpl: async () => ({ stdout: '', stderr: '' }),
        spawnImpl: createMockSpawn(({ args, opts, child }) => {
          // Active spinner MUST already be stopped & cleared (\r\x1b[2K) before npm publish starts
          spinnerClearedBeforePublish = ttyChunks.at(-1) === '\r\x1b[2K'
          capturedClaimArgs = args
          capturedClaimStdio = opts.stdio
          child.stderr.emit('data', Buffer.from('npm notice publishing draft\n'))
          child.emit('close', 0, null)
        })
      }),
      0
    )
    assert.equal(JSON.parse(ttyClaimIo.out.join('\n')).name, 'kx92')
    assert.equal(spinnerClearedBeforePublish, true)
    assert.deepEqual(capturedClaimStdio, ['inherit', 'inherit', 'pipe'])
    assert.deepEqual(capturedClaimArgs, [
      'publish',
      '--access',
      'public',
      '--tag',
      'draft',
      '--otp',
      '123456'
    ])

    assert.ok(ttyChunks.some(c => c.includes('resolving all-the-package-names tarball')))
    assert.ok(ttyChunks.some(c => c.includes('syncing corpus:')))
    assert.ok(ttyChunks.some(c => c.includes('swapping sqlite corpus index')))
    assert.ok(ttyChunks.some(c => c.includes('checking 1 names')))
    assert.ok(ttyChunks.some(c => c.includes('\r\x1b[2K') && c.includes('scanning:')))
    assert.ok(ttyChunks.some(c => c.includes('checking kx92 availability')))
    assert.ok(ttyChunks.some(c => c.includes('npm notice publishing draft')))
    assert.ok(ttyChunks.some(c => c.includes('creating github repository')))
    assert.equal(ttyChunks.at(-1), '\r\x1b[2K')

    // --quiet suppresses all TTY spinner output
    const quietChunks = []
    const quietIo = createIo()
    assert.equal(
      await runCli(['check', 'mqwire', '--quiet', '--json'], {
        ...quietIo,
        stderrStream: {
          isTTY: true,
          columns: 72,
          write (s) {
            quietChunks.push(s)
          }
        },
        ci: false,
        cacheDir: tmpDir,
        minPackages: 5,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.deepEqual(quietChunks, [])
    assert.equal(JSON.parse(quietIo.out.join('\n'))[0].candidate, 'mqwire')

    // --no-repo --path and --no-fs CLI flows (including dry-run without owner)
    const noRepoDryIo = createIo()
    assert.equal(
      await runCli(['claim', 'qv71', '--no-fs', '--dry-run'], {
        ...noRepoDryIo,
        cacheDir: tmpDir,
        cwd: workDir,
        fetchImpl: async () => ({ status: 404, headers: new Headers() })
      }),
      0
    )
    assert.match(noRepoDryIo.out.join('\n'), /Dry run for qv71/)

    const noFsLiveIo = createIo()
    assert.equal(
      await runCli(
        ['claim', 'qv71', '--no-fs', '--author', 'Jane Doe', '--email', 'jane@example.com', '--url', 'https://example.com', '--quiet'],
        {
          ...noFsLiveIo,
          cacheDir: tmpDir,
          cwd: workDir,
          interactive: false,
          fetchImpl: async () => ({ status: 404, headers: new Headers() }),
          execFileImpl: async cmd => {
            throw new Error(`unexpected ${cmd}`)
          },
          spawnImpl: createMockSpawn(({ child }) => {
            child.emit('close', 0, null)
          })
        }
      ),
      0
    )
    assert.match(noFsLiveIo.out.join('\n'), /temporary scaffold removed/)

    const customTarget = path.join(workDir, 'my-custom-dir')
    const noRepoLiveIo = createIo()
    assert.equal(
      await runCli(
        ['claim', 'bx84', '--no-repo', '--path', customTarget, '--author', 'Jane Doe', '--quiet'],
        {
          ...noRepoLiveIo,
          cacheDir: tmpDir,
          cwd: workDir,
          interactive: false,
          fetchImpl: async () => ({ status: 404, headers: new Headers() }),
          execFileImpl: async (cmd, args) => {
            if (cmd === 'git' && args[0] === 'config') {
              return { stdout: '', stderr: '' }
            }
            throw new Error(`unexpected ${cmd}`)
          },
          spawnImpl: createMockSpawn(({ child }) => {
            child.emit('close', 0, null)
          })
        }
      ),
      0
    )
    assert.match(noRepoLiveIo.out.join('\n'), /no repo created/)
    assert.ok(noRepoLiveIo.out.join('\n').includes(customTarget))
  })
})
