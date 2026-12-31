import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getProbe, isKnownPackage, openCache, setProbe } from './cache.js'
import { assessSimilarity, normalizeMoniker } from './similarity.js'
import { probePackage } from './sync.js'

export function formatAuthorField ({ author, email, url } = {}) {
  const name = typeof author === 'string' ? author.trim() : ''
  const mail = typeof email === 'string' ? email.trim() : ''
  const site = typeof url === 'string' ? url.trim() : ''
  if (!name) return ''
  let out = name
  if (mail) out += ` <${mail}>`
  if (site) out += ` (${site})`
  return out
}

export function formatLicenseHolder ({ author, email, owner, name } = {}) {
  const holder = (typeof author === 'string' && author.trim()) || owner || name || ''
  const mail = typeof email === 'string' ? email.trim() : ''
  return mail ? `${holder} <${mail}>` : holder
}

export function execCommand (cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    nodeExecFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout ?? ''
        err.stderr = stderr ?? ''
        reject(err)
        return
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

export function runNpmPublish ({
  args,
  cwd,
  interactive = Boolean(process.stdin?.isTTY && process.stdout?.isTTY),
  quiet = false,
  stderrStream = process.stderr,
  spawnImpl = nodeSpawn
}) {
  const stdio = interactive
    ? ['inherit', 'inherit', 'pipe']
    : ['ignore', 'pipe', 'pipe']

  return new Promise((resolve, reject) => {
    const child = spawnImpl('npm', args, { cwd, stdio })
    const stdoutChunks = []
    const stderrChunks = []

    if (child.stdout) {
      child.stdout.on('data', chunk => {
        stdoutChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
    }

    if (child.stderr) {
      child.stderr.on('data', chunk => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        stderrChunks.push(buf)
        if (!quiet && stderrStream && typeof stderrStream.write === 'function') {
          stderrStream.write(typeof chunk === 'string' ? chunk : buf.toString('utf8'))
        }
      })
    }

    child.once('error', err => {
      err.stdout = Buffer.concat(stdoutChunks).toString('utf8')
      err.stderr = Buffer.concat(stderrChunks).toString('utf8')
      reject(err)
    })

    child.once('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0) {
        resolve({ stdout, stderr, code: 0 })
        return
      }
      const reason = signal ? `signal ${signal}` : `exit code ${code}`
      const err = new Error(`npm publish failed with ${reason}`)
      err.exitCode = code
      err.signal = signal
      err.stdout = stdout
      err.stderr = stderr
      reject(err)
    })
  })
}

export function isEotpError (errorOutput) {
  if (typeof errorOutput !== 'string' || errorOutput.length === 0) {
    return false
  }
  return /\bEOTP\b/i.test(errorOutput) || /one-time password/i.test(errorOutput)
}

export function parseE403Conflicts (errorOutput) {
  if (typeof errorOutput !== 'string' || errorOutput.length === 0) {
    return { isE403: false, conflicts: [], conflictHint: null }
  }

  const isE403 =
    /\bE403\b/i.test(errorOutput) ||
    /\b403\s+Forbidden\b/i.test(errorOutput) ||
    /too similar to existing packages?/i.test(errorOutput)

  if (!isE403) {
    return { isE403: false, conflicts: [], conflictHint: null }
  }

  const match = errorOutput.match(
    /too similar to existing packages?[:\s]+([^;\r\n]+?)(?:;|\.?\s+try renaming|\r|\n|$)/i
  )

  if (match && match[1]) {
    const conflicts = match[1]
      .split(/[,\s]+/)
      .map(token => token.replace(/^['"`]+|['"`.]+$/g, '').trim())
      .filter(Boolean)
    if (conflicts.length > 0) {
      return {
        isE403: true,
        conflicts,
        conflictHint: conflicts.join(',')
      }
    }
  }

  const first403Line = errorOutput
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => /403|similar|forbidden/i.test(line))

  return {
    isE403: true,
    conflicts: [],
    conflictHint: first403Line || 'E403 Forbidden'
  }
}

function buildMitLicense (author, year) {
  return `MIT License

Copyright (c) ${year} ${author}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`
}

export function buildScaffoldFiles ({ name, owner, description, author, email, url, workflows, year, repo = true }) {
  const pkg = {
    name,
    version: '0.0.0-draft.0',
    description
  }

  if (repo && owner) {
    pkg.homepage = `https://github.com/${owner}/${name}#readme`
    pkg.bugs = {
      url: `https://github.com/${owner}/${name}/issues`
    }
    pkg.repository = {
      type: 'git',
      url: `git+https://github.com/${owner}/${name}.git`
    }
  }

  pkg.license = 'MIT'
  const authorField = formatAuthorField({ author, email, url })
  if (authorField) {
    pkg.author = authorField
  }
  pkg.type = 'module'
  pkg.main = 'index.js'
  pkg.files = ['index.js', 'README.md', 'LICENSE']
  pkg.engines = {
    node: '>=24.0.0'
  }

  const licenseHolder = formatLicenseHolder({ author, email, owner, name })

  const files = {
    'package.json': `${JSON.stringify(pkg, null, 2)}\n`,
    'index.js': 'export default {}\n',
    'README.md': `# \`${name}\`\n\n${description}\n`,
    LICENSE: buildMitLicense(licenseHolder, year),
    '.gitignore': 'node_modules/\ncoverage/\nlcov.info\n.DS_Store\n'
  }

  if (workflows) {
    files['.github/workflows/ci.yml'] = [
      'name: ci',
      '',
      'on:',
      '  push:',
      "    branches: ['**']",
      '  pull_request:',
      '  workflow_dispatch:',
      '',
      'permissions:',
      '  contents: read',
      '',
      'concurrency:',
      '  group: ci-$' + '{{ github.ref }}',
      '  cancel-in-progress: true',
      '',
      'jobs:',
      '  node:',
      '    uses: codin-gg/.github/.github/workflows/ci-node.yml@main',
      ''
    ].join('\n')

    files['.github/workflows/cd.yml'] = [
      'name: cd',
      '',
      'on:',
      '  workflow_run:',
      '    workflows: [ci]',
      '    types: [completed]',
      '    branches: [main]',
      '',
      'permissions:',
      '  contents: write',
      '  id-token: write',
      '',
      'jobs:',
      '  npm:',
      "    if: github.event.workflow_run.event == 'push' && github.event.workflow_run.conclusion == 'success'",
      '    uses: codin-gg/.github/.github/workflows/cd-npm.yml@main',
      '    secrets: inherit',
      ''
    ].join('\n')
  }

  return files
}

async function pathExists (targetPath) {
  try {
    await stat(targetPath)
    return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    throw err
  }
}

export async function claimPackage (name, options = {}) {
  if (typeof name !== 'string' || name.trim() === '' || /\s/.test(name)) {
    throw new TypeError('claimPackage requires strictly ONE explicit package name string')
  }

  if (name !== name.toLowerCase()) {
    throw new Error(`Invalid package name "${name}": npm package names must be lowercase`)
  }

  const info = normalizeMoniker(name)
  if (!info.valid) {
    throw new Error(`Invalid package name "${name}": ${info.reason}`)
  }

  const {
    desc,
    description: descAlt,
    visibility = 'public',
    workflows = false,
    force = false,
    dryRun = false,
    noRepo = false,
    noFs = false,
    targetPath,
    otp,
    quiet = false,
    interactive = Boolean(process.stdin?.isTTY && process.stdout?.isTTY),
    stderrStream = process.stderr,
    cwd = process.cwd(),
    author,
    email,
    url,
    fetchImpl = globalThis.fetch,
    registryUrl,
    probeTtlMs,
    execFileImpl = execCommand,
    spawnImpl = nodeSpawn,
    now = Date.now(),
    onProgress
  } = options

  if (visibility !== 'public' && visibility !== 'private') {
    throw new RangeError(`Invalid visibility "${visibility}". Expected "public" or "private".`)
  }

  if (noFs && targetPath !== undefined) {
    throw new Error('Cannot combine --no-fs with --path')
  }

  if (targetPath !== undefined && (typeof targetPath !== 'string' || targetPath.trim().length === 0)) {
    throw new Error('Invalid --path value: expected a non-empty directory path')
  }

  const effectiveNoRepo = Boolean(noRepo || noFs)

  let trimmedOtp = null
  if (otp !== undefined) {
    if (typeof otp !== 'string' || otp.trim().length === 0) {
      throw new Error('Invalid --otp value: expected a non-empty one-time password code')
    }
    trimmedOtp = otp.trim()
  }

  const publishArgs = ['publish', '--access', 'public', '--tag', 'draft']
  if (trimmedOtp) {
    publishArgs.push('--otp', trimmedOtp)
  }

  const ownsDb = !options.db
  const db = options.db ?? (await openCache(options))

  try {
    if (!dryRun && typeof onProgress === 'function') {
      onProgress({ phase: 'checking', name })
    }

    // 1. Pre-check offline cache, similarity risk, and live availability upfront
    const cachedProbe = getProbe(db, name, { ttlMs: probeTtlMs, now })
    if (cachedProbe) {
      if (cachedProbe.status === 'taken') {
        throw new Error(`Package "${name}" is already taken on npm`)
      }
      if (cachedProbe.status === 'reserved_by_me' && !force) {
        throw new Error(`Package "${name}" is already marked as reserved_by_me in cache`)
      }
      if (cachedProbe.status === 'blocked_e403' && !force) {
        throw new Error(
          `Package "${name}" was previously rejected with E403 (${cachedProbe.conflictHint || 'similar package'}). Pass --force to retry.`
        )
      }
    }

    if (isKnownPackage(db, name) && !(cachedProbe?.status === 'reserved_by_me' && force)) {
      throw new Error(`Package "${name}" is already taken on npm`)
    }

    const similarity = assessSimilarity(name, db)
    if ((similarity.risk === 'high' || similarity.risk === 'blocked') && !force) {
      throw new Error(
        `Refusing to claim "${name}": ${similarity.risk} E403 similarity risk against [${similarity.collisions.join(', ')}]. Pass --force to override.`
      )
    }

    const probe = await probePackage(name, {
      db,
      probeTtlMs,
      registryUrl,
      fetchImpl,
      now
    })

    if (probe.status === 'taken') {
      throw new Error(`Package "${name}" is already taken on npm`)
    }

    // 2. Resolve target GitHub owner (skipped when --no-repo / --no-fs)
    let owner = options.owner || options.org || ''
    if (!effectiveNoRepo && !owner) {
      const { stdout } = await execFileImpl('gh', ['api', 'user', '--jq', '.login'], { cwd })
      owner = String(stdout ?? '').trim()
    }
    if (!effectiveNoRepo && !owner) {
      throw new Error('Unable to resolve GitHub owner; pass --owner <user-or-org> or authenticate gh')
    }

    const customTargetDir = targetPath ? path.resolve(cwd, targetPath) : path.resolve(cwd, name)
    if (!noFs && (await pathExists(customTargetDir))) {
      throw new Error(`Target directory "${customTargetDir}" already exists`)
    }

    // Resolve author/email from explicit options or git config
    let resolvedAuthor = typeof author === 'string' ? author.trim() : ''
    let resolvedEmail = typeof email === 'string' ? email.trim() : ''
    const resolvedUrl = typeof url === 'string' ? url.trim() : ''

    if (!resolvedAuthor) {
      try {
        const { stdout } = await execFileImpl('git', ['config', 'user.name'], { cwd })
        resolvedAuthor = String(stdout ?? '').trim()
      } catch {
        resolvedAuthor = ''
      }
    }

    if (!resolvedEmail) {
      try {
        const { stdout } = await execFileImpl('git', ['config', 'user.email'], { cwd })
        resolvedEmail = String(stdout ?? '').trim()
      } catch {
        resolvedEmail = ''
      }
    }

    const description = desc || descAlt || `${name} draft reservation`
    const year = new Date(now).getUTCFullYear()
    const scaffoldFiles = buildScaffoldFiles({
      name,
      owner,
      description,
      author: resolvedAuthor,
      email: resolvedEmail,
      url: resolvedUrl,
      workflows,
      year,
      repo: !effectiveNoRepo
    })

    const displayTarget = noFs ? path.join(os.tmpdir(), `e403-${name}-XXXXXX`) : customTargetDir
    const trustCommand = effectiveNoRepo
      ? null
      : `npm trust github ${name} --repo ${owner}/${name} --file cd.yml --env npm --allow-publish --yes`
    const steps = [
      `scaffold ${displayTarget} (${Object.keys(scaffoldFiles).join(', ')})`,
      `npm ${publishArgs.join(' ')}`
    ]
    if (noFs) {
      steps.push(`remove temporary scaffold ${displayTarget}`)
    } else if (!effectiveNoRepo) {
      steps.push(
        'git init && git add . && git commit -m "adds initial 0.0.0-draft.0 scaffold"',
        `gh repo create ${owner}/${name} --${visibility} --source=. --remote=origin --push`,
        trustCommand
      )
    }

    if (dryRun) {
      return {
        dryRun: true,
        name,
        owner: owner || null,
        visibility,
        repo: !effectiveNoRepo,
        noFs: Boolean(noFs),
        targetDir: noFs ? null : customTargetDir,
        similarity,
        files: Object.keys(scaffoldFiles),
        steps,
        trustCommand
      }
    }

    const targetDir = noFs
      ? await mkdtemp(path.join(os.tmpdir(), `e403-${name}-`))
      : customTargetDir

    // 3. Write scaffold to targetDir (or ephemeral tmpdir when --no-fs)
    try {
      for (const [relPath, content] of Object.entries(scaffoldFiles)) {
        const fullPath = path.join(targetDir, relPath)
        await mkdir(path.dirname(fullPath), { recursive: true })
        await writeFile(fullPath, content, 'utf8')
      }

      // 4. Execute npm publish --access public --tag draft FIRST (before touching GitHub!)
      if (typeof onProgress === 'function') {
        onProgress({ phase: 'publishing', name })
      }
      try {
        await runNpmPublish({
          args: publishArgs,
          cwd: targetDir,
          interactive,
          quiet,
          stderrStream,
          spawnImpl
        })
      } catch (err) {
        await rm(targetDir, { recursive: true, force: true })

        const combinedOutput = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join('\n')

        if (isEotpError(combinedOutput)) {
          const eotpError = new Error(
            `npm publish for "${name}" requires 2FA/WebAuthn authentication (EOTP). Run "e403 claim ${name}" in an interactive terminal to complete browser login, or pass "--otp <code>".`
          )
          eotpError.code = 'EOTP'
          throw eotpError
        }

        const parsed = parseE403Conflicts(combinedOutput)

        if (parsed.isE403) {
          setProbe(db, {
            name,
            status: 'blocked_e403',
            httpCode: 403,
            conflictHint: parsed.conflictHint,
            checkedAt: now
          })

          const e403Error = new Error(
            `npm publish rejected "${name}" with E403 (${parsed.conflictHint}). Aborted before GitHub repo creation.`
          )
          e403Error.code = 'E403'
          e403Error.conflicts = parsed.conflicts
          e403Error.conflictHint = parsed.conflictHint
          throw e403Error
        }

        throw err
      }

      // 5. Mark reserved_by_me in SQLite once 0.0.0-draft.0 lands on npm
      setProbe(db, {
        name,
        status: 'reserved_by_me',
        httpCode: 200,
        conflictHint: null,
        checkedAt: now
      })

      // 6. Initialize git repository and create + push GitHub repo unless --no-repo / --no-fs
      if (!effectiveNoRepo) {
        if (typeof onProgress === 'function') {
          onProgress({ phase: 'creating_repo', name, owner })
        }
        await execFileImpl('git', ['init'], { cwd: targetDir })
        await execFileImpl('git', ['add', '.'], { cwd: targetDir })
        await execFileImpl('git', ['commit', '-m', 'adds initial 0.0.0-draft.0 scaffold'], {
          cwd: targetDir
        })
        await execFileImpl(
          'gh',
          [
            'repo',
            'create',
            `${owner}/${name}`,
            `--${visibility}`,
            '--source=.',
            '--remote=origin',
            '--push'
          ],
          { cwd: targetDir }
        )
      }

      return {
        dryRun: false,
        name,
        owner: owner || null,
        visibility,
        repo: !effectiveNoRepo,
        noFs: Boolean(noFs),
        targetDir: noFs ? null : targetDir,
        similarity,
        files: Object.keys(scaffoldFiles),
        steps,
        trustCommand
      }
    } finally {
      if (noFs) {
        await rm(targetDir, { recursive: true, force: true })
      }
    }
  } finally {
    if (ownsDb) {
      db.close()
    }
  }
}
