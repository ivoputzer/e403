import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { promisify } from 'node:util'
import e403Default, { VERSION, insertKnownPackages, openCache, runCli } from '../index.js'

const execFileAsync = promisify(execFile)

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

    const vIo = createIo()
    assert.equal(await runCli(['--version'], vIo), 0)
    assert.deepEqual(vIo.out, [VERSION])

    const hIo = createIo()
    assert.equal(await runCli(['--help'], hIo), 0)
    assert.match(hIo.out.join('\n'), /Usage:/)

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

  it('executes sync, check, scan, and claim commands in text and --json formats', async () => {
    // 1. sync
    const syncIo = createIo()
    const syncCode = await runCli(['sync'], {
      ...syncIo,
      cacheDir: tmpDir,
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
    assert.equal(await runCli(['sync'], { ...skipIo, cacheDir: tmpDir, now: 2000 }), 0)
    assert.match(skipIo.out[0], /skipped \(cache is fresh\)/)

    const jsonSyncIo = createIo()
    assert.equal(
      await runCli(['sync', '--json'], {
        ...jsonSyncIo,
        cacheDir: tmpDir,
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
      await runCli(['claim', 'tz60', '--owner', 'ivoputzer', '--workflows'], {
        ...liveClaimIo,
        cacheDir: tmpDir,
        cwd: workDir,
        fetchImpl: async () => ({ status: 404, headers: new Headers() }),
        execFileImpl: async () => ({ stdout: '', stderr: '' })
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
  })
})
