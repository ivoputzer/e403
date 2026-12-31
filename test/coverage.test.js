import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  TokenBucket,
  assessSimilarity,
  claimPackage,
  computeStems,
  countKnownPackages,
  createSimilarityIndex,
  createSpinner,
  damerauLevenshtein,
  extractTarEntryStream,
  generateCandidates,
  insertKnownPackages,
  isInteractiveTerminal,
  openCache,
  runNpmPublish,
  scanCandidates,
  setProbe,
  streamPackageNames,
  syncCorpus,
  truncateStatusText
} from '../index.js'
import { commitCorpusStage } from '../lib/cache.js'

const encoder = new TextEncoder()

function tarHeader (name, size, { typeflag = '0', base256 = false, sizeField, signed = false } = {}) {
  const header = new Uint8Array(512)
  encoder.encodeInto(name, header.subarray(0, 100))
  encoder.encodeInto('0000644\0', header.subarray(100, 108))
  encoder.encodeInto('0000000\0', header.subarray(108, 116))
  encoder.encodeInto('0000000\0', header.subarray(116, 124))
  if (base256) {
    header[124] = 0x80
    let v = size
    for (let i = 135; i > 124; i--) {
      header[i] = v & 0xff
      v = Math.floor(v / 256)
    }
  } else if (sizeField !== undefined) {
    encoder.encodeInto(sizeField, header.subarray(124, 136))
  } else {
    encoder.encodeInto(size.toString(8).padStart(11, '0') + '\0', header.subarray(124, 136))
  }
  encoder.encodeInto('03566147224\0', header.subarray(136, 148))
  header.fill(32, 148, 156)
  header[156] = typeflag.charCodeAt(0)
  encoder.encodeInto('ustar\0', header.subarray(257, 263))
  let sum = 0
  for (let i = 0; i < 512; i++) {
    sum += signed && header[i] > 127 ? header[i] - 256 : header[i]
  }
  encoder.encodeInto(sum.toString(8).padStart(6, '0') + '\0 ', header.subarray(148, 156))
  return header
}

function tarEntry (name, data, opts) {
  const payload = typeof data === 'string' ? encoder.encode(data) : data
  const padded = new Uint8Array(Math.ceil(payload.byteLength / 512) * 512)
  padded.set(payload)
  return [tarHeader(name, payload.byteLength, opts), padded]
}

function concat (parts) {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function chunkedStream (buf, size = buf.byteLength || 1) {
  let offset = 0
  return new ReadableStream({
    pull (controller) {
      if (offset >= buf.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(buf.slice(offset, offset + size))
      offset += size
    }
  })
}

function chunksToStream (chunks) {
  let index = 0
  return new ReadableStream({
    pull (controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      const item = chunks[index++]
      controller.enqueue(typeof item === 'string' ? encoder.encode(item) : item)
    }
  })
}

async function readAllText (stream) {
  return new Response(stream).text()
}

function createMockSpawn (onSpawn) {
  return (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = opts?.stdio?.[1] === 'pipe' ? new EventEmitter() : null
    child.stderr = opts?.stdio?.[2] === 'pipe' ? new EventEmitter() : null
    queueMicrotask(() => onSpawn({ cmd, args, opts, child }))
    return child
  }
}

describe('edge-case coverage for tar extraction, streaming, cache, claim, scan, similarity, and spinner', () => {
  let tmpDir
  let workDir
  let db

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e403-cov-'))
    workDir = await mkdtemp(path.join(os.tmpdir(), 'e403-cov-work-'))
    db = await openCache({ cacheDir: tmpDir })
  })

  afterEach(async () => {
    db.close()
    await rm(tmpDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  })

  it('extracts names.json across 512-byte chunk boundaries after skipping prior entries', async () => {
    const payload = JSON.stringify(Array.from({ length: 80 }, (_, i) => `pkg-${i}`))
    const tar = concat([
      ...tarEntry('package/readme.md', 'x'.repeat(600)),
      ...tarEntry('package/names.json', payload),
      new Uint8Array(1024)
    ])
    assert.ok(payload.length > 512)
    assert.equal(await readAllText(extractTarEntryStream(chunkedStream(tar, 512))), payload)
  })

  it('parses GNU base-256 sizes, signed checksums, and empty USTAR size fields', async () => {
    const tar = concat([
      ...tarEntry('package/blob.bin', 'abc', { base256: true, signed: true }),
      tarHeader('package/empty.txt', 0, { sizeField: '' }),
      ...tarEntry('package/names.json', '["alpha"]')
    ])
    assert.equal(await readAllText(extractTarEntryStream(chunkedStream(tar))), '["alpha"]')
  })

  it('rejects malformed, truncated, or names.json-less tar archives', async () => {
    const invalidSize = tarHeader('package/bad.txt', 0, { sizeField: 'zz' })
    await assert.rejects(() => readAllText(extractTarEntryStream(chunkedStream(invalidSize))), /Invalid USTAR size field/)

    const noTrailer = concat(tarEntry('package/readme.md', 'hello'))
    await assert.rejects(() => readAllText(extractTarEntryStream(chunkedStream(noTrailer))), /did not contain names\.json/)

    const truncatedHeader = tarHeader('package/names.json', 10).slice(0, 100)
    await assert.rejects(() => readAllText(extractTarEntryStream(chunkedStream(truncatedHeader))), /Unexpected EOF while reading USTAR header/)

    const truncatedSkip = concat([tarHeader('package/big.bin', 2000), new Uint8Array(512)])
    await assert.rejects(() => readAllText(extractTarEntryStream(chunkedStream(truncatedSkip, 512))), /Unexpected EOF while skipping USTAR entry/)

    const truncatedPayload = concat([tarHeader('package/names.json', 1000), new Uint8Array(512)])
    await assert.rejects(() => readAllText(extractTarEntryStream(chunkedStream(truncatedPayload, 512))), /Unexpected EOF while reading USTAR entry payload/)
  })

  it('handles zero-length names.json entries and stream cancellation', async () => {
    const emptyNames = concat([tarHeader('package/names.json', 0), new Uint8Array(1024)])
    assert.equal(await readAllText(extractTarEntryStream(chunkedStream(emptyNames))), '')

    let cancelled = false
    const source = new ReadableStream({
      pull () {},
      cancel () {
        cancelled = true
      }
    })
    await extractTarEntryStream(source).cancel()
    assert.equal(cancelled, true)
  })

  it('skips whitespace-only leading chunks, empty chunks, and empty corpus bodies', async () => {
    const names = []
    for await (const name of streamPackageNames(chunksToStream(['   \n  ', '["a","b"]']))) {
      names.push(name)
    }
    assert.deepEqual(names, ['a', 'b'])

    const res = await syncCorpus({
      db,
      force: true,
      minPackages: 2,
      sourceUrl: 'https://example.test/names.json',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: chunksToStream([new Uint8Array(0), '["alpha","beta"]'])
      })
    })
    assert.equal(res.packageCount, 2)

    await assert.rejects(
      () =>
        syncCorpus({
          db,
          force: true,
          minPackages: 1,
          sourceUrl: 'https://example.test/empty.json',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: chunksToStream([])
          })
        }),
      /yielded only 0 valid unscoped packages/
    )
  })

  it('rolls back failed bulk inserts and failed corpus stage commits', () => {
    insertKnownPackages(db, ['alpha', 'beta'])

    function * explodingNames () {
      yield 'gamma'
      throw new Error('generator exploded')
    }
    assert.throws(() => insertKnownPackages(db, explodingNames()), /generator exploded/)
    assert.equal(countKnownPackages(db), 2)

    // No staging table exists, so the swap fails and the transaction must roll back intact
    assert.throws(() => commitCorpusStage(db, { lastSyncAt: 1, etag: null }))
    assert.equal(countKnownPackages(db), 2)
  })

  it('detects interactive terminals, buffers string stdout, and rethrows non-ENOENT path errors', async () => {
    assert.equal(isInteractiveTerminal({ isTTY: true }, { isTTY: true }), true)
    assert.equal(isInteractiveTerminal({ isTTY: true }, {}), false)
    assert.equal(isInteractiveTerminal({}, { isTTY: true }), false)
    assert.equal(typeof isInteractiveTerminal(), 'boolean')

    const res = await runNpmPublish({
      args: ['publish'],
      interactive: false,
      quiet: true,
      spawnImpl: createMockSpawn(({ child }) => {
        child.stdout.emit('data', '+ pkg@0.0.0-draft.0\n')
        child.emit('close', 0, null)
      })
    })
    assert.equal(res.stdout, '+ pkg@0.0.0-draft.0\n')

    const defaultMode = await runNpmPublish({
      args: ['publish'],
      quiet: true,
      spawnImpl: createMockSpawn(({ child }) => {
        child.emit('close', 0, null)
      })
    })
    assert.equal(defaultMode.code, 0)

    await writeFile(path.join(workDir, 'afile'), 'not a directory')
    await assert.rejects(
      () =>
        claimPackage('zq81', {
          db,
          cwd: workDir,
          noRepo: true,
          targetPath: path.join(workDir, 'afile', 'sub'),
          fetchImpl: async () => ({ status: 404, headers: new Headers() })
        }),
      err => err.code === 'ENOTDIR'
    )
  })

  it('allows forcing a re-claim of a reserved_by_me package that is already known', async () => {
    setProbe(db, { name: 'minepkg2', status: 'reserved_by_me', httpCode: 200 })
    const plan = await claimPackage('minepkg2', {
      db,
      cwd: workDir,
      force: true,
      noRepo: true,
      dryRun: true,
      author: 'Jane Doe',
      email: 'jane@example.com',
      fetchImpl: async () => {
        throw new Error('cached probe should short-circuit network')
      }
    })
    assert.equal(plan.dryRun, true)
    assert.equal(plan.repo, false)
  })

  it('generates alnum, starred, literal, and 3-char pronounceable candidates', () => {
    const alnumPattern = [...generateCandidates({ pattern: '?#', charset: 'alnum' })]
    assert.equal(alnumPattern.length, 260)
    assert.ok(alnumPattern.every(w => /^[a-z][0-9]$/.test(w)))

    const starredPool = [...generateCandidates({ pattern: '[ab]*' })].slice(0, 60)
    assert.ok(starredPool.every(w => /^[ab][a-z]+$/.test(w)))

    const iter = generateCandidates({ pattern: '*x', charset: 'alnum' })
    const starredAlnum = []
    for (const w of iter) {
      starredAlnum.push(w)
      if (starredAlnum.length >= 40) break
    }
    assert.ok(starredAlnum.every(w => /^[a-z][a-z0-9]*x$/.test(w)))

    assert.deepEqual([...generateCandidates({ pattern: 'zqwire' })], ['zqwire'])

    const threeChar = [...generateCandidates({ length: 3, pronounceable: true })]
    assert.equal(threeChar.length, 3000)
    assert.equal(new Set(threeChar).size, 3000)
    assert.ok(threeChar.some(w => /^[a-z][aeiou][0-9]$/.test(w)))
  })

  it('recovers the token bucket chain after a failing sleep and reports scan progress', async () => {
    const bucket = new TokenBucket({
      ratePerSecond: 1,
      capacity: 1,
      sleepFn: async () => {
        throw new Error('sleep failed')
      }
    })
    await bucket.acquire()
    await assert.rejects(() => bucket.acquire(), /sleep failed/)

    insertKnownPackages(db, ['qos'])
    setProbe(db, { name: 'qos2', status: 'free', httpCode: 404 })
    const risky = await scanCandidates({ db, candidates: ['qos2'], includeRisky: true })
    assert.equal(risky[0].status, 'free')
    assert.equal(risky[0].risk, 'high')

    setProbe(db, { name: 'zqwire', status: 'free', httpCode: 404 })
    const cachedEvents = []
    const cached = await scanCandidates({
      db,
      pattern: 'zqwire',
      limit: 1,
      onProgress: e => cachedEvents.push(e)
    })
    assert.deepEqual(cached.map(r => r.candidate), ['zqwire'])
    assert.ok(cachedEvents.some(e => e.phase === 'scanning' && e.free === 1))

    const screenedEvents = []
    const none = await scanCandidates({
      db,
      pattern: '[a-e]?wire',
      limit: 1,
      ratePerSecond: 100_000,
      onProgress: e => screenedEvents.push(e),
      fetchImpl: async () => ({ status: 200, headers: new Headers() })
    })
    assert.deepEqual(none, [])
    assert.ok(screenedEvents.some(e => e.phase === 'scanning' && e.screened === 100))
  })

  it('covers stems, DP buffer growth, transpositions, short candidates, and index bookkeeping', () => {
    assert.ok(Array.isArray(computeStems('js-node-cli', 'jsnodecli')))

    const longA = 'a'.repeat(40)
    const longB = 'a'.repeat(39) + 'b'
    assert.equal(damerauLevenshtein(longA, longB), 1)

    insertKnownPackages(db, ['abcd', 'q-s', 'ms', 'q', 'mqtt'])
    const index = createSimilarityIndex(db)

    for (const sample of ['acbd', 'acbe', 'ms', 'q', 'qs', 'mx']) {
      assert.deepEqual(index.assess(sample), assessSimilarity(sample, db), sample)
    }
    assert.equal(index.assess('acbd').risk, 'high')
    assert.equal(index.assess('qs').risk, 'blocked')

    index.recordKnown('dgram')
    index.recordKnown('averyveryverylongname')
    index.recordKnown('mqtt')
    assert.equal(index.isKnown('mqtt', 4), true)
    assert.equal(index.isKnown('mqtt', 40), true)
    assert.equal(index.isKnown('nopex', 40), false)
  })

  it('recomputes full distance for shorter-bucket edge rows in sparse corpora', async () => {
    const sparseDir = await mkdtemp(path.join(os.tmpdir(), 'e403-sparse-'))
    const sparse = await openCache({ cacheDir: sparseDir })
    try {
      insertKnownPackages(sparse, ['xyz'])
      const index = createSimilarityIndex(sparse)
      assert.deepEqual(index.assess('xabc'), assessSimilarity('xabc', sparse))
    } finally {
      sparse.close()
      await rm(sparseDir, { recursive: true, force: true })
    }
  })

  it('handles nullish spinner text, zero columns, default streams, and SIGINT exit codes', () => {
    assert.equal(truncateStatusText(undefined), '')
    assert.equal(truncateStatusText('abc', 0), 'abc')

    const quiet = createSpinner({ quiet: true })
    quiet.update(undefined)
    assert.equal(quiet.text, '')
    quiet.stop()

    const chunks = []
    const codes = []
    const bus = new EventEmitter()
    const spinner = createSpinner({
      stream: { isTTY: true, columns: 40, write: s => chunks.push(s) },
      ci: false,
      intervalMs: 0,
      signalTarget: bus,
      exitOnSigint: true,
      exit: code => codes.push(code)
    })
    spinner.update('probing...')
    bus.emit('SIGINT')
    assert.deepEqual(codes, [130])
    assert.equal(chunks.at(-1), '\r\x1b[2K')
    assert.equal(bus.listenerCount('SIGINT'), 0)
  })
})
