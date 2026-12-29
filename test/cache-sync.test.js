import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import zlib from 'node:zlib'
import {
  countKnownPackages,
  getMeta,
  getProbe,
  insertKnownPackages,
  isKnownPackage,
  openCache,
  probePackage,
  resolveCacheDir,
  resolveDbPath,
  setMeta,
  setProbe,
  streamPackageNames,
  syncCorpus,
  toPackageRow
} from '../index.js'

function chunksToStream (chunks) {
  const encoder = new TextEncoder()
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

describe('SQLite WAL cache, streaming corpus sync, and cached probes', () => {
  let tmpDir
  let prevEnv

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e403-cache-'))
    prevEnv = process.env.E403_CACHE_DIR
    process.env.E403_CACHE_DIR = tmpDir
  })

  afterEach(async () => {
    if (prevEnv === undefined) {
      delete process.env.E403_CACHE_DIR
    } else {
      process.env.E403_CACHE_DIR = prevEnv
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('configures WAL mode, resolves paths, and stores packages, probes, and meta', async () => {
    assert.equal(resolveCacheDir(), tmpDir)
    assert.equal(resolveCacheDir({ cacheDir: '/tmp/custom-e403' }), path.resolve('/tmp/custom-e403'))
    assert.equal(resolveDbPath({ dbPath: '/tmp/custom.sqlite' }), path.resolve('/tmp/custom.sqlite'))

    delete process.env.E403_CACHE_DIR
    assert.ok(resolveCacheDir().endsWith(path.join('.cache', 'e403')))
    process.env.E403_CACHE_DIR = tmpDir

    const db = await openCache()
    try {
      const journal = db.prepare('PRAGMA journal_mode').get()
      assert.equal(String(journal.journal_mode).toLowerCase(), 'wal')

      assert.equal(toPackageRow(123), null)
      assert.equal(toPackageRow(''), null)
      assert.equal(toPackageRow('@scoped/pkg'), null)
      assert.equal(toPackageRow('---'), null)

      const inserted = insertKnownPackages(db, ['mqtt', '@babel/core', 'm.test', ''])
      assert.equal(inserted, 2)
      assert.equal(countKnownPackages(db), 2)
      assert.equal(isKnownPackage(db, 'mqtt'), true)
      assert.equal(isKnownPackage(db, '@babel/core'), false)

      setMeta(db, 'etag', '"v1"')
      assert.equal(getMeta(db, 'etag'), '"v1"')
      assert.equal(getMeta(db, 'missing'), null)

      setProbe(db, {
        name: 'newpkg',
        status: 'reserved_by_me',
        httpCode: 200,
        checkedAt: 1000
      })
      assert.equal(isKnownPackage(db, 'newpkg'), true)
      assert.equal(getProbe(db, 'newpkg', { ttlMs: 500, now: 1200 })?.status, 'reserved_by_me')
      assert.equal(getProbe(db, 'newpkg', { ttlMs: 500, now: 2000 }), null)
      assert.equal(getProbe(db, 'unknown'), null)

      assert.throws(() => setProbe(db, { name: 'x', status: 'bogus' }), RangeError)
      assert.throws(() => countKnownPackages(null), TypeError)
    } finally {
      db.close()
    }
  })

  it('streams multi-chunk JSON arrays with escapes, skips fresh caches, and handles 304', async () => {
    const progressUpdates = []
    let fetchCalls = 0

    const mockFetch = async (url, init) => {
      fetchCalls++
      if (init?.headers?.['if-none-match'] === '"etag-1"') {
        return {
          ok: false,
          status: 304,
          headers: new Headers({ etag: '"etag-1"' })
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"etag-1"' }),
        body: chunksToStream([
          '  [\n  "mqtt", "@scope/ignored", "md',
          '5",\n  "m.test", "esca\\"ped\\\\\\b\\f\\n\\r\\t\\u0061", "qs", "q"\n]'
        ])
      }
    }

    const streamed = []
    for await (const item of streamPackageNames(chunksToStream(['["a\\/b", "\\z"]']))) {
      streamed.push(item)
    }
    assert.deepEqual(streamed, ['a/b', 'z'])

    const first = await syncCorpus({
      cacheDir: tmpDir,
      batchSize: 4,
      now: 10_000,
      fetchImpl: mockFetch,
      onProgress: p => progressUpdates.push(p.inserted)
    })

    assert.equal(first.skipped, false)
    assert.equal(first.packageCount, 6)
    assert.equal(first.etag, '"etag-1"')
    assert.equal(progressUpdates.length, 2)
    assert.equal(fetchCalls, 1)

    // Within 7-day TTL -> skips without hitting fetch
    const second = await syncCorpus({
      cacheDir: tmpDir,
      now: 20_000,
      fetchImpl: mockFetch
    })
    assert.equal(second.skipped, true)
    assert.equal(second.notModified, false)
    assert.equal(fetchCalls, 1)

    // Expired TTL -> sends If-None-Match and handles 304 Not Modified
    const third = await syncCorpus({
      cacheDir: tmpDir,
      now: 10_000 + 8 * 24 * 60 * 60 * 1000,
      fetchImpl: mockFetch
    })
    assert.equal(third.skipped, true)
    assert.equal(third.notModified, true)
    assert.equal(fetchCalls, 2)
  })

  it('supports newline-delimited and gzipped corpus streams and surfaces HTTP errors', async () => {
    const gzPayload = zlib.gzipSync(Buffer.from('alpha\n@scoped/skip\nbeta\ngamma'))

    const gzRes = await syncCorpus({
      cacheDir: tmpDir,
      force: true,
      sourceUrl: 'https://example.test/names.txt.gz',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: chunksToStream([gzPayload])
      })
    })
    assert.equal(gzRes.packageCount, 3)

    await assert.rejects(
      () =>
        syncCorpus({
          cacheDir: tmpDir,
          force: true,
          fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers() })
        }),
      /HTTP 503/
    )

    await assert.rejects(
      () =>
        syncCorpus({
          cacheDir: tmpDir,
          force: true,
          fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: null })
        }),
      /readable stream body/
    )
  })

  it('caches registry HTTP probes, falls back on 405, and retries 429 with Retry-After', async () => {
    const db = await openCache({ cacheDir: tmpDir })
    insertKnownPackages(db, ['already-known'])

    try {
      // Invalid name
      const inv = await probePackage('dgram', { db })
      assert.equal(inv.status, 'invalid')

      const emptyInv = await probePackage('', { db })
      assert.equal(emptyInv.status, 'invalid')

      // Known offline package -> 0 HTTP requests
      const known = await probePackage('already-known', {
        db,
        fetchImpl: async () => {
          throw new Error('should not fetch known package')
        }
      })
      assert.equal(known.status, 'taken')
      assert.equal(known.cached, true)

      // 404 free -> cached on second query
      let freeFetches = 0
      const fetch404 = async () => {
        freeFetches++
        return { status: 404, headers: new Headers() }
      }
      const p1 = await probePackage('mqwire', { db, fetchImpl: fetch404, now: 5000 })
      const p2 = await probePackage('mqwire', { db, fetchImpl: fetch404, now: 5001 })
      assert.equal(p1.status, 'free')
      assert.equal(p1.cached, false)
      assert.equal(p2.status, 'free')
      assert.equal(p2.cached, true)
      assert.equal(freeFetches, 1)

      // 405 on HEAD -> fallback to GET -> 200 taken
      const methods = []
      const takenRes = await probePackage('live-taken', {
        db,
        fetchImpl: async (_url, init) => {
          methods.push(init.method)
          if (init.method === 'HEAD') return { status: 405, headers: new Headers() }
          return { status: 200, headers: new Headers() }
        }
      })
      assert.deepEqual(methods, ['HEAD', 'GET'])
      assert.equal(takenRes.status, 'taken')
      assert.equal(isKnownPackage(db, 'live-taken'), true)

      // 429 Too Many Requests with Retry-After -> retries and succeeds
      const sleeps = []
      let attempts = 0
      const retryRes = await probePackage('zp64', {
        cacheDir: tmpDir,
        sleepImpl: async ms => {
          sleeps.push(ms)
        },
        fetchImpl: async () => {
          attempts++
          if (attempts === 1) {
            return { status: 429, headers: new Headers({ 'retry-after': '1' }) }
          }
          if (attempts === 2) {
            return { status: 429, headers: new Headers() }
          }
          return { status: 404, headers: new Headers() }
        }
      })
      assert.equal(retryRes.status, 'free')
      assert.deepEqual(sleeps, [1000, 500])

      // Default sleepImpl on 0s Retry-After
      let zeroRetry = 0
      const quickRetry = await probePackage('e403z', {
        db,
        fetchImpl: async () => {
          zeroRetry++
          if (zeroRetry === 1) {
            return { status: 429, headers: new Headers({ 'retry-after': '0' }) }
          }
          return { status: 404, headers: new Headers() }
        }
      })
      assert.equal(quickRetry.status, 'free')

      // Exhausted 429 retries
      await assert.rejects(
        () =>
          probePackage('tz60', {
            db,
            maxRetries: 1,
            sleepImpl: async () => {},
            fetchImpl: async () => ({ status: 429, headers: new Headers() })
          }),
        /retry budget/
      )

      // Unexpected 500
      await assert.rejects(
        () =>
          probePackage('tz61', {
            db,
            fetchImpl: async () => ({ status: 500, headers: new Headers() })
          }),
        /unexpected HTTP 500/
      )
    } finally {
      db.close()
    }
  })
})
