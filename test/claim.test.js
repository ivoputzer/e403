import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { access, mkdtemp, readFile, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  claimPackage,
  execCommand,
  formatAuthorField,
  formatLicenseHolder,
  getProbe,
  insertKnownPackages,
  isEotpError,
  openCache,
  parseE403Conflicts,
  runNpmPublish,
  setProbe
} from '../index.js'

function createMockSpawn (handler) {
  return (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = opts?.stdio?.[1] === 'pipe' ? new EventEmitter() : null
    child.stderr = opts?.stdio?.[2] === 'pipe' ? new EventEmitter() : null

    queueMicrotask(() => {
      handler({ cmd, args, opts, child })
    })

    return child
  }
}

describe('single-package 0.0.0-draft.0 claim & GitHub repo bootstrapper', () => {
  let tmpDir
  let workDir
  let db

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e403-claim-cache-'))
    workDir = await mkdtemp(path.join(os.tmpdir(), 'e403-claim-work-'))
    db = await openCache({ cacheDir: tmpDir })
    insertKnownPackages(db, ['mqtt', 'md5', 'ms', 'qs', 'q', 'qos', 'm.test', 'existingpkg'])
  })

  afterEach(async () => {
    db.close()
    await rm(tmpDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  })

  it('parses E403 and EOTP errors and handles runNpmPublish stdio & error paths', async () => {
    const okExec = await execCommand(process.execPath, ['-e', 'process.stdout.write("ready")'])
    assert.equal(okExec.stdout, 'ready')
    await assert.rejects(() =>
      execCommand(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(2)'])
    )

    assert.equal(isEotpError(''), false)
    assert.equal(isEotpError('npm error code E403'), false)
    assert.equal(isEotpError('npm error code EOTP'), true)
    assert.equal(isEotpError('This operation requires a one-time password.'), true)

    assert.equal(parseE403Conflicts('').isE403, false)
    assert.equal(parseE403Conflicts('ENEEDAUTH not logged in').isE403, false)

    const multi = parseE403Conflicts(
      "npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/mq5 - Package name too similar to existing packages mqtt,mz,ms,mv,mri,msw,md5,mem,qs,q; try renaming your package to '@ivoputzer/mq5'"
    )
    assert.equal(multi.isE403, true)
    assert.deepEqual(multi.conflicts, ['mqtt', 'mz', 'ms', 'mv', 'mri', 'msw', 'md5', 'mem', 'qs', 'q'])
    assert.equal(multi.conflictHint, 'mqtt,mz,ms,mv,mri,msw,md5,mem,qs,q')

    const generic403 = parseE403Conflicts('npm error E403 403 Forbidden - blocked by policy')
    assert.equal(generic403.isE403, true)
    assert.deepEqual(generic403.conflicts, [])
    assert.match(generic403.conflictHint, /403/)

    // Non-TTY runNpmPublish uses ['ignore', 'pipe', 'pipe'] and buffers stdout/stderr
    const forwarded = []
    let capturedStdio = null
    const nonTtyRes = await runNpmPublish({
      args: ['publish', '--tag', 'draft'],
      interactive: false,
      stderrStream: { write: s => forwarded.push(s) },
      spawnImpl: createMockSpawn(({ opts, child }) => {
        capturedStdio = opts.stdio
        child.stdout.emit('data', Buffer.from('+ pkg@0.0.0-draft.0\n'))
        child.stderr.emit('data', 'npm notice publishing\n')
        child.emit('close', 0, null)
      })
    })
    assert.deepEqual(capturedStdio, ['ignore', 'pipe', 'pipe'])
    assert.match(nonTtyRes.stdout, /0\.0\.0-draft\.0/)
    assert.deepEqual(forwarded, ['npm notice publishing\n'])

    // Spawn error and signal termination paths
    await assert.rejects(
      () =>
        runNpmPublish({
          args: ['publish'],
          interactive: false,
          quiet: true,
          spawnImpl: createMockSpawn(({ child }) => {
            child.stderr.emit('data', Buffer.from('partial err'))
            child.emit('error', new Error('ENOENT npm'))
          })
        }),
      /ENOENT npm/
    )

    await assert.rejects(
      () =>
        runNpmPublish({
          args: ['publish'],
          interactive: false,
          quiet: true,
          spawnImpl: createMockSpawn(({ child }) => {
            child.emit('close', null, 'SIGTERM')
          })
        }),
      /signal SIGTERM/
    )
  })

  it('enforces single-package, naming, visibility, otp, similarity, and directory safety rails', async () => {
    await assert.rejects(() => claimPackage(''), TypeError)
    await assert.rejects(() => claimPackage('pkg1 pkg2'), TypeError)
    await assert.rejects(() => claimPackage('UpperPkg', { db }), /lowercase/)
    await assert.rejects(() => claimPackage('dgram', { db }), /core module/)
    await assert.rejects(
      () => claimPackage('mqwire', { db, visibility: 'internal' }),
      RangeError
    )
    await assert.rejects(() => claimPackage('mqwire', { db, otp: '   ' }), /Invalid --otp/)
    await assert.rejects(() => claimPackage('mqwire', { db, otp: 123456 }), /Invalid --otp/)
    await assert.rejects(
      () => claimPackage('mqwire', { db, noFs: true, targetPath: 'custom-dir' }),
      /Cannot combine --no-fs with --path/
    )
    await assert.rejects(
      () => claimPackage('mqwire', { db, targetPath: '   ' }),
      /Invalid --path/
    )

    // High-risk similarity blocked without --force
    await assert.rejects(() => claimPackage('mq5', { db }), /high E403 similarity risk/)

    // Taken package blocked (offline known_packages, cached probe, and live HTTP 200)
    await assert.rejects(() => claimPackage('existingpkg', { db }), /already taken/)

    setProbe(db, { name: 'probetaken', status: 'taken', httpCode: 200, checkedAt: 1000 })
    await assert.rejects(() => claimPackage('probetaken', { db, now: 1100 }), /already taken/)

    await assert.rejects(
      () =>
        claimPackage('remotelive', {
          db,
          owner: 'ivoputzer',
          cwd: workDir,
          fetchImpl: async () => ({ status: 200, headers: new Headers() })
        }),
      /already taken/
    )

    // Previously reserved_by_me or blocked_e403 blocked without --force
    setProbe(db, { name: 'minepkg', status: 'reserved_by_me', httpCode: 200, checkedAt: 1000 })
    await assert.rejects(() => claimPackage('minepkg', { db, now: 1100 }), /reserved_by_me/)

    setProbe(db, {
      name: 'oldblock',
      status: 'blocked_e403',
      httpCode: 403,
      conflictHint: 'old',
      checkedAt: 1000
    })
    await assert.rejects(() => claimPackage('oldblock', { db, now: 1100 }), /previously rejected/)

    // Missing GitHub owner when gh returns empty
    await assert.rejects(
      () =>
        claimPackage('mqwire', {
          db,
          cwd: workDir,
          fetchImpl: async () => ({ status: 404, headers: new Headers() }),
          execFileImpl: async () => ({ stdout: '  \n', stderr: '' })
        }),
      /Unable to resolve GitHub owner/
    )

    // Existing target directory refused
    await mkdir(path.join(workDir, 'mqwire'))
    await assert.rejects(
      () =>
        claimPackage('mqwire', {
          db,
          owner: 'ivoputzer',
          cwd: workDir,
          fetchImpl: async () => ({ status: 404, headers: new Headers() })
        }),
      /already exists/
    )
  })

  it('supports --dry-run (with --otp) without writing files or invoking npm publish or gh repo create', async () => {
    assert.equal(formatAuthorField({}), '')
    assert.equal(formatAuthorField({ author: 'Jane Doe' }), 'Jane Doe')
    assert.equal(formatAuthorField({ author: 'Jane Doe', email: 'jane@example.com' }), 'Jane Doe <jane@example.com>')
    assert.equal(
      formatAuthorField({ author: 'Jane Doe', email: 'jane@example.com', url: 'https://example.com' }),
      'Jane Doe <jane@example.com> (https://example.com)'
    )
    assert.equal(formatLicenseHolder({ author: 'Jane Doe', email: 'jane@example.com' }), 'Jane Doe <jane@example.com>')
    assert.equal(formatLicenseHolder({ owner: 'jdoe' }), 'jdoe')
    assert.equal(formatLicenseHolder({ name: 'mypkg' }), 'mypkg')
    assert.equal(formatLicenseHolder({}), '')

    const calls = []
    const plan = await claimPackage('mqwire', {
      db,
      cwd: workDir,
      otp: ' 123456 ',
      workflows: true,
      dryRun: true,
      fetchImpl: async () => ({ status: 404, headers: new Headers() }),
      execFileImpl: async (cmd, args) => {
        calls.push([cmd, ...args])
        if (cmd === 'gh' && args[0] === 'api') {
          return { stdout: 'ivoputzer\n', stderr: '' }
        }
        if (cmd === 'git' && args[0] === 'config' && args[1] === 'user.name') {
          return { stdout: 'Jane Doe\n', stderr: '' }
        }
        if (cmd === 'git' && args[0] === 'config' && args[1] === 'user.email') {
          return { stdout: 'jane@example.com\n', stderr: '' }
        }
        throw new Error(`Unexpected command in dry-run: ${cmd}`)
      },
      spawnImpl: () => {
        throw new Error('Unexpected spawn in dry-run')
      }
    })

    assert.equal(plan.dryRun, true)
    assert.equal(plan.owner, 'ivoputzer')
    assert.ok(plan.steps.includes('npm publish --access public --tag draft --otp 123456'))
    assert.ok(plan.files.includes('.github/workflows/ci.yml'))
    assert.ok(plan.files.includes('.github/workflows/cd.yml'))
    assert.deepEqual(calls, [
      ['gh', 'api', 'user', '--jq', '.login'],
      ['git', 'config', 'user.name'],
      ['git', 'config', 'user.email']
    ])
    await assert.rejects(() => access(path.join(workDir, 'mqwire')))
  })

  it('aborts gh repo create, cleans up scaffold, and caches blocked_e403 or surfaces EOTP hint', async () => {
    const commands = []
    const seenStdio = []

    await assert.rejects(
      () =>
        claimPackage('zp64', {
          db,
          owner: 'ivoputzer',
          author: 'Test Author',
          email: 'test@example.com',
          cwd: workDir,
          interactive: false,
          quiet: true,
          now: 50_000,
          fetchImpl: async () => ({ status: 404, headers: new Headers() }),
          execFileImpl: async (cmd, args) => {
            commands.push([cmd, ...args])
            return { stdout: '', stderr: '' }
          },
          spawnImpl: createMockSpawn(({ cmd, args, opts, child }) => {
            commands.push([cmd, ...args])
            seenStdio.push(opts.stdio)
            child.stderr.emit(
              'data',
              Buffer.from(
                'npm error code E403\nnpm error 403 403 Forbidden - Package name too similar to existing packages zp,z64; try renaming\n'
              )
            )
            child.emit('close', 1, null)
          })
        }),
      err => {
        assert.equal(err.code, 'E403')
        assert.deepEqual(err.conflicts, ['zp', 'z64'])
        assert.equal(err.conflictHint, 'zp,z64')
        return true
      }
    )

    assert.deepEqual(seenStdio, [['ignore', 'pipe', 'pipe']])
    assert.deepEqual(commands, [['npm', 'publish', '--access', 'public', '--tag', 'draft']])
    await assert.rejects(() => access(path.join(workDir, 'zp64')))

    const cached = getProbe(db, 'zp64', { now: 50_001 })
    assert.equal(cached.status, 'blocked_e403')
    assert.equal(cached.httpCode, 403)
    assert.equal(cached.conflictHint, 'zp,z64')

    // EOTP failure cleans up scaffold, does NOT mark blocked_e403, skips gh repo create, and gives --otp hint
    await assert.rejects(
      () =>
        claimPackage('tz60', {
          db,
          owner: 'ivoputzer',
          author: 'Test Author',
          email: 'test@example.com',
          cwd: workDir,
          interactive: false,
          quiet: true,
          now: 50_000,
          fetchImpl: async () => ({ status: 404, headers: new Headers() }),
          execFileImpl: async () => {
            throw new Error('should not call git or gh on EOTP')
          },
          spawnImpl: createMockSpawn(({ child }) => {
            child.stderr.emit(
              'data',
              Buffer.from('npm error code EOTP\nnpm error This operation requires a one-time password.\n')
            )
            child.emit('close', 1, null)
          })
        }),
      err => {
        assert.equal(err.code, 'EOTP')
        assert.match(err.message, /interactive terminal/)
        assert.match(err.message, /--otp <code>/)
        return true
      }
    )
    await assert.rejects(() => access(path.join(workDir, 'tz60')))
    // Probe stays 'free' from pre-check, NOT poisoned as blocked_e403
    assert.equal(getProbe(db, 'tz60', { now: 50_001 })?.status, 'free')

    // Non-E403 / non-EOTP publish failure also cleans up directory without touching GitHub
    await assert.rejects(
      () =>
        claimPackage('kx88', {
          db,
          owner: 'ivoputzer',
          author: 'Test Author',
          email: 'test@example.com',
          cwd: workDir,
          interactive: false,
          quiet: true,
          fetchImpl: async () => ({ status: 404, headers: new Headers() }),
          execFileImpl: async () => {
            throw new Error('should not call git or gh')
          },
          spawnImpl: createMockSpawn(({ child }) => {
            child.stderr.emit('data', Buffer.from('npm error network timeout\n'))
            child.emit('close', 1, null)
          })
        }),
      /exit code 1/
    )
    await assert.rejects(() => access(path.join(workDir, 'kx88')))
  })

  it('spawns interactive npm publish with inherited stdin/stdout and completes gh repo create', async () => {
    const commands = []
    const liveStderr = []
    let publishStdio = null

    const res = await claimPackage('mqwire', {
      cacheDir: tmpDir,
      cwd: workDir,
      desc: 'Zero-dependency wire protocol',
      visibility: 'public',
      url: 'https://github.com/ivoputzer',
      otp: '654321',
      interactive: true,
      stderrStream: { write: s => liveStderr.push(s) },
      workflows: true,
      now: Date.UTC(2026, 11, 29),
      fetchImpl: async () => ({ status: 404, headers: new Headers() }),
      execFileImpl: async (cmd, args) => {
        commands.push([cmd, ...args])
        if (cmd === 'gh' && args[0] === 'api') {
          return { stdout: 'ivoputzer\n', stderr: '' }
        }
        if (cmd === 'git' && args[0] === 'config' && args[1] === 'user.name') {
          return { stdout: 'Ivo von Putzer\n', stderr: '' }
        }
        if (cmd === 'git' && args[0] === 'config' && args[1] === 'user.email') {
          return { stdout: 'ivo@example.com\n', stderr: '' }
        }
        return { stdout: 'ok\n', stderr: '' }
      },
      spawnImpl: createMockSpawn(({ cmd, args, opts, child }) => {
        commands.push([cmd, ...args])
        publishStdio = opts.stdio
        child.stderr.emit('data', Buffer.from('npm notice Tarball Details\n'))
        child.emit('close', 0, null)
      })
    })

    assert.equal(res.dryRun, false)
    assert.equal(res.owner, 'ivoputzer')
    assert.deepEqual(publishStdio, ['inherit', 'inherit', 'pipe'])
    assert.deepEqual(liveStderr, ['npm notice Tarball Details\n'])
    assert.equal(
      res.trustCommand,
      'npm trust github mqwire --repo ivoputzer/mqwire --file cd.yml --env npm --allow-publish --yes'
    )

    assert.deepEqual(commands, [
      ['gh', 'api', 'user', '--jq', '.login'],
      ['git', 'config', 'user.name'],
      ['git', 'config', 'user.email'],
      ['npm', 'publish', '--access', 'public', '--tag', 'draft', '--otp', '654321'],
      ['git', 'init'],
      ['git', 'add', '.'],
      ['git', 'commit', '-m', 'adds initial 0.0.0-draft.0 scaffold'],
      [
        'gh',
        'repo',
        'create',
        'ivoputzer/mqwire',
        '--public',
        '--source=.',
        '--remote=origin',
        '--push'
      ]
    ])

    const pkgJson = JSON.parse(
      await readFile(path.join(workDir, 'mqwire', 'package.json'), 'utf8')
    )
    assert.equal(pkgJson.name, 'mqwire')
    assert.equal(pkgJson.version, '0.0.0-draft.0')
    assert.equal(pkgJson.author, 'Ivo von Putzer <ivo@example.com> (https://github.com/ivoputzer)')
    assert.equal(pkgJson.license, 'MIT')
    assert.equal(pkgJson.repository.url, 'git+https://github.com/ivoputzer/mqwire.git')

    const licenseText = await readFile(path.join(workDir, 'mqwire', 'LICENSE'), 'utf8')
    assert.match(licenseText, /Copyright \(c\) 2026 Ivo von Putzer <ivo@example\.com>\n/)
    assert.doesNotMatch(licenseText, /https:\/\/github\.com/)

    const cdYml = await readFile(path.join(workDir, 'mqwire', '.github/workflows/cd.yml'), 'utf8')
    assert.match(cdYml, /workflow_run:/)
    assert.doesNotMatch(cdYml, /tags:/)

    const verifyDb = await openCache({ cacheDir: tmpDir })
    try {
      const probe = getProbe(verifyDb, 'mqwire', { now: Date.UTC(2026, 11, 29) + 1000 })
      assert.equal(probe.status, 'reserved_by_me')
    } finally {
      verifyDb.close()
    }
  })

  it('supports --no-repo with --path (omits homepage/bugs/repository, skips git and gh)', async () => {
    const customDir = path.join(workDir, 'nested', 'custom-mq')
    const commands = []

    const res = await claimPackage('mqwire', {
      db,
      cwd: workDir,
      targetPath: customDir,
      noRepo: true,
      interactive: false,
      quiet: true,
      now: Date.UTC(2026, 11, 31),
      fetchImpl: async () => ({ status: 404, headers: new Headers() }),
      execFileImpl: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'config') {
          throw new Error('git config not set')
        }
        commands.push([cmd, ...args])
        throw new Error(`Unexpected git/gh command with --no-repo: ${cmd}`)
      },
      spawnImpl: createMockSpawn(({ cmd, args, opts, child }) => {
        commands.push([cmd, ...args])
        assert.equal(opts.cwd, customDir)
        child.emit('close', 0, null)
      })
    })

    assert.equal(res.dryRun, false)
    assert.equal(res.repo, false)
    assert.equal(res.noFs, false)
    assert.equal(res.owner, null)
    assert.equal(res.targetDir, customDir)
    assert.equal(res.trustCommand, null)
    assert.deepEqual(commands, [['npm', 'publish', '--access', 'public', '--tag', 'draft']])

    const pkgJson = JSON.parse(await readFile(path.join(customDir, 'package.json'), 'utf8'))
    assert.equal(pkgJson.name, 'mqwire')
    assert.equal(pkgJson.version, '0.0.0-draft.0')
    assert.equal('author' in pkgJson, false)
    assert.equal('homepage' in pkgJson, false)
    assert.equal('bugs' in pkgJson, false)
    assert.equal('repository' in pkgJson, false)
    await assert.rejects(() => access(path.join(customDir, '.git')))

    assert.equal(getProbe(db, 'mqwire', { now: Date.UTC(2026, 11, 31) + 1000 })?.status, 'reserved_by_me')
  })

  it('supports --no-fs using an ephemeral temp directory deleted after publish (implies --no-repo)', async () => {
    let publishCwd = null
    let pkgSnapshot = null

    const dryPlan = await claimPackage('zp64', {
      db,
      cwd: workDir,
      noFs: true,
      dryRun: true,
      fetchImpl: async () => ({ status: 404, headers: new Headers() })
    })
    assert.equal(dryPlan.dryRun, true)
    assert.equal(dryPlan.repo, false)
    assert.equal(dryPlan.noFs, true)
    assert.equal(dryPlan.owner, null)
    assert.equal(dryPlan.targetDir, null)
    assert.equal(dryPlan.trustCommand, null)
    assert.ok(dryPlan.steps.some(s => s.startsWith('remove temporary scaffold ')))

    const res = await claimPackage('zp64', {
      db,
      cwd: workDir,
      author: 'Jane Doe',
      email: 'jane@example.com',
      url: 'https://example.com',
      noFs: true,
      interactive: false,
      quiet: true,
      now: Date.UTC(2026, 11, 31),
      fetchImpl: async () => ({ status: 404, headers: new Headers() }),
      execFileImpl: async cmd => {
        throw new Error(`Unexpected git/gh command with --no-fs: ${cmd}`)
      },
      spawnImpl: createMockSpawn(async ({ opts, child }) => {
        publishCwd = opts.cwd
        pkgSnapshot = JSON.parse(await readFile(path.join(publishCwd, 'package.json'), 'utf8'))
        child.emit('close', 0, null)
      })
    })

    assert.equal(res.repo, false)
    assert.equal(res.noFs, true)
    assert.equal(res.owner, null)
    assert.equal(res.targetDir, null)
    assert.equal(res.trustCommand, null)
    assert.ok(publishCwd && publishCwd !== path.join(workDir, 'zp64'))
    assert.equal(pkgSnapshot.name, 'zp64')
    assert.equal(pkgSnapshot.author, 'Jane Doe <jane@example.com> (https://example.com)')
    assert.equal('homepage' in pkgSnapshot, false)
    assert.equal('bugs' in pkgSnapshot, false)
    assert.equal('repository' in pkgSnapshot, false)
    // Ephemeral temp directory removed after publish
    await assert.rejects(() => access(publishCwd))
    // No folder left in cwd
    await assert.rejects(() => access(path.join(workDir, 'zp64')))
    assert.equal(getProbe(db, 'zp64', { now: Date.UTC(2026, 11, 31) + 1000 })?.status, 'reserved_by_me')
  })
})
