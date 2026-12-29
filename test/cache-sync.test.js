import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import zlib from 'node:zlib'
import {
  DEFAULT_CORPUS_URL,
  FALLBACK_CORPUS_URL,
  countKnownPackages,
  getMeta,
  getProbe,
  insertKnownPackages,
  isKnownPackage,
  isValidUnscopedPackage,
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

function buildUstarTgz (entries) {
  const encoder = new TextEncoder()
  const blocks = []

  for (const entry of entries) {
    const payload = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const header = new Uint8Array(512)

    const pathStr = entry.path
    const prefixStr = entry.prefix ?? ''
    encoder.encodeInto(pathStr, header.subarray(0, 100))
    encoder.encodeInto('0000644\0', header.subarray(100, 108))
    encoder.encodeInto('0000000\0', header.subarray(108, 116))
    encoder.encodeInto('0000000\0', header.subarray(116, 124))

    const sizeOctal = payload.byteLength.toString(8).padStart(11, '0') + '\0'
    encoder.encodeInto(sizeOctal, header.subarray(124, 136))
    encoder.encodeInto('03566147224\0', header.subarray(136, 148))
    // Fill checksum field with spaces first
    header.fill(32, 148, 156)
    header[156] = (entry.typeflag ?? '0').charCodeAt(0)
    encoder.encodeInto('ustar\0', header.subarray(257, 263))
    encoder.encodeInto('00', header.subarray(263, 265))
    if (prefixStr) {
      encoder.encodeInto(prefixStr, header.subarray(345, 500))
    }

    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    const chkOctal = sum.toString(8).padStart(6, '0') + '\0 '
    encoder.encodeInto(chkOctal, header.subarray(148, 156))

    blocks.push(header)

    if (payload.byteLength > 0) {
      const paddedLen = Math.ceil(payload.byteLength / 512) * 512
      const dataBlock = new Uint8Array(paddedLen)
      dataBlock.set(payload, 0)
      blocks.push(dataBlock)
    }
  }

  // Two trailing 512-byte zero blocks
  blocks.push(new Uint8Array(1024))

  const totalLen = blocks.reduce((acc, b) => acc + b.byteLength, 0)
  const tarBuf = new Uint8Array(totalLen)
  let offset = 0
  for (const b of blocks) {
    tarBuf.set(b, offset)
    offset += b.byteLength
  }

  return zlib.gzipSync(tarBuf)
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

  it('configures WAL mode, validates unscoped monikers, and stores packages, probes, and meta', async () => {
    assert.equal(resolveCacheDir(), tmpDir)
    assert.equal(resolveCacheDir({ cacheDir: '/tmp/custom-e403' }), path.resolve('/tmp/custom-e403'))
    assert.equal(resolveDbPath({ dbPath: '/tmp/custom.sqlite' }), path.resolve('/tmp/custom.sqlite'))

    delete process.env.E403_CACHE_DIR
    assert.ok(resolveCacheDir().endsWith(path.join('.cache', 'e403')))
    process.env.E403_CACHE_DIR = tmpDir

    assert.equal(isValidUnscopedPackage('mqtt'), true)
    assert.equal(isValidUnscopedPackage('oid sha256:050da6'), false)
    assert.equal(isValidUnscopedPackage('size 127280539'), false)
    assert.equal(isValidUnscopedPackage('UpperCase'), false)
    assert.equal(isValidUnscopedPackage('.hidden'), false)

    const db = await openCache()
    try {
      const journal = db.prepare('PRAGMA journal_mode').get()
      assert.equal(String(journal.journal_mode).toLowerCase(), 'wal')

      assert.equal(toPackageRow(123), null)
      assert.equal(toPackageRow(''), null)
      assert.equal(toPackageRow('@scoped/pkg'), null)
      assert.equal(toPackageRow('---'), null)
      assert.equal(toPackageRow('oid sha256:abc'), null)

      const inserted = insertKnownPackages(db, ['mqtt', '@babel/core', 'm.test', 'oid sha256:1', ''])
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

    const mockFetch = async (_url, init) => {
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
          '5",\n  "m.test", "esc\\u002dpkg", "oid sha256:skip", "UpperSkip", "qs", "q"\n]'
        ])
      }
    }

    const streamed = []
    for await (const item of streamPackageNames(
      chunksToStream(['["a\\/b", "x\\"y\\\\\\b\\f\\n\\r\\t\\z"]'])
    )) {
      streamed.push(item)
    }
    assert.deepEqual(streamed, ['a/b', 'x"y\\\b\f\n\r\tz'])

    const first = await syncCorpus({
      cacheDir: tmpDir,
      sourceUrl: 'https://example.test/names.json',
      minPackages: 5,
      batchSize: 4,
      now: 10_000,
      fetchImpl: mockFetch,
      onProgress: p => progressUpdates.push(p)
    })

    assert.equal(first.skipped, false)
    assert.equal(first.packageCount, 6)
    assert.equal(first.etag, '"etag-1"')
    assert.equal(progressUpdates[0].phase, 'resolving')
    assert.ok(progressUpdates.some(p => p.phase === 'syncing' && p.bytes > 0))
    assert.equal(progressUpdates.at(-1).phase, 'indexing')
    assert.equal(fetchCalls, 1)

    // Within 7-day TTL and >= minPackages -> skips without hitting fetch
    const second = await syncCorpus({
      cacheDir: tmpDir,
      sourceUrl: 'https://example.test/names.json',
      minPackages: 5,
      now: 20_000,
      fetchImpl: mockFetch
    })
    assert.equal(second.skipped, true)
    assert.equal(second.notModified, false)
    assert.equal(fetchCalls, 1)

    // Expired TTL -> sends If-None-Match and handles 304 Not Modified
    const third = await syncCorpus({
      cacheDir: tmpDir,
      sourceUrl: 'https://example.test/names.json',
      minPackages: 5,
      now: 10_000 + 8 * 24 * 60 * 60 * 1000,
      fetchImpl: mockFetch
    })
    assert.equal(third.skipped, true)
    assert.equal(third.notModified, true)
    assert.equal(fetchCalls, 2)
  })

  it('rejects Git LFS pointers, HTML bodies, and under-floor streams without poisoning cache', async () => {
    const db = await openCache({ cacheDir: tmpDir })
    try {
      insertKnownPackages(db, ['mqtt', 'md5', 'ms', 'qs', 'q'])
      setMeta(db, 'last_sync_at', 5000)
      setMeta(db, 'package_count', 5)
      setMeta(db, 'etag', '"good-etag"')

      const lfsPointer = [
        'version https://git-lfs.github.com/spec/v1',
        'oid sha256:050da6fdf494d5f08692ae2fc45646752aa19e7f41e48c8f45b5355436e39de2',
        'size 127280539',
        ''
      ].join('\n')

      await assert.rejects(
        () =>
          syncCorpus({
            db,
            force: true,
            minPackages: 3,
            sourceUrl: 'https://raw.githubusercontent.com/nice-registry/all-the-package-names/master/names.json',
            now: 99_000,
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              headers: new Headers({ etag: '"lfs-etag"' }),
              body: chunksToStream([lfsPointer.slice(0, 10), lfsPointer.slice(10)])
            })
          }),
        /Git LFS pointer/
      )

      // Metadata & known_packages remain intact
      assert.equal(countKnownPackages(db), 5)
      assert.equal(getMeta(db, 'last_sync_at'), '5000')
      assert.equal(getMeta(db, 'etag'), '"good-etag"')

      // HTML error body rejected cleanly
      await assert.rejects(
        () =>
          syncCorpus({
            db,
            force: true,
            minPackages: 1,
            sourceUrl: 'https://example.test/error',
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              headers: new Headers(),
              body: chunksToStream(['<!DOCTYPE html><html><body>Rate limited</body></html>'])
            })
          }),
        /HTML document/
      )

      // Stream below minPackages floor rejected without updating meta
      await assert.rejects(
        () =>
          syncCorpus({
            db,
            force: true,
            minPackages: 10,
            sourceUrl: 'https://example.test/tiny.json',
            now: 99_999,
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              headers: new Headers({ etag: '"tiny-etag"' }),
              body: chunksToStream(['["mqtt","md5"]'])
            })
          }),
        /minimum required: 10/
      )

      assert.equal(countKnownPackages(db), 5)
      assert.equal(getMeta(db, 'last_sync_at'), '5000')
      assert.equal(getMeta(db, 'etag'), '"good-etag"')

      await assert.rejects(() => syncCorpus({ db, minPackages: -1 }), RangeError)
    } finally {
      db.close()
    }
  })

  it('self-heals poisoned v0.1.0 2-row caches even when last_sync_at is recent', async () => {
    const db = await openCache({ cacheDir: tmpDir })
    try {
      // Simulate poisoned v0.1.0 SQLite state
      db.exec(`
        INSERT INTO known_packages (name, normalized, length) VALUES
          ('oid sha256:050da6', 'oidsha256050da6', 15),
          ('size 127280539', 'size127280539', 13);
      `)
      setMeta(db, 'last_sync_at', 50_000)
      setMeta(db, 'package_count', 2)
      setMeta(db, 'etag', '"poisoned-lfs-etag"')
      setProbe(db, { name: 'myreserved', status: 'reserved_by_me', httpCode: 200, checkedAt: 50_000 })

      let sawIfNoneMatch = false
      const healed = await syncCorpus({
        db,
        force: false,
        minPackages: 5,
        sourceUrl: 'https://example.test/clean.json',
        now: 50_100, // Only 100ms after poisoned sync (< 7 days!)
        fetchImpl: async (_url, init) => {
          if (init?.headers?.['if-none-match']) sawIfNoneMatch = true
          return {
            ok: true,
            status: 200,
            headers: new Headers({ etag: '"clean-etag"' }),
            body: chunksToStream(['["mqtt","md5","ms","qs","q","qos"]'])
          }
        }
      })

      assert.equal(sawIfNoneMatch, false)
      assert.equal(healed.skipped, false)
      // 6 streamed + 1 preserved reserved_by_me probe = 7 clean rows, 0 poisoned LFS rows
      assert.equal(healed.packageCount, 7)
      assert.equal(isKnownPackage(db, 'oid sha256:050da6'), false)
      assert.equal(isKnownPackage(db, 'size 127280539'), false)
      assert.equal(isKnownPackage(db, 'myreserved'), true)
      assert.equal(isKnownPackage(db, 'mqtt'), true)
    } finally {
      db.close()
    }
  })

  it('extracts package/names.json from npm packument .tgz tarballs and falls back on primary error', async () => {
    const tgzBytes = buildUstarTgz([
      { path: 'cli.js', prefix: 'package', data: '#!/usr/bin/env node\nconsole.log(1)\n' },
      {
        path: 'names.json',
        prefix: 'package',
        data: '["mqtt","md5","ms","qs","q","qos","@scoped/skip","Invalid Name"]'
      },
      { path: 'package.json', prefix: 'package', data: '{"name":"all-the-package-names"}' }
    ])

    let tarballDownloads = 0
    const packumentFetch = async url => {
      if (url === DEFAULT_CORPUS_URL) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: chunksToStream([
            JSON.stringify({
              name: 'all-the-package-names',
              version: '2.0.2669',
              dist: {
                tarball: 'https://registry.npmjs.org/all-the-package-names/-/all-the-package-names-2.0.2669.tgz',
                integrity: 'sha512-fixed'
              }
            })
          ])
        }
      }
      if (url.endsWith('.tgz')) {
        tarballDownloads++
        // Split tgz across uneven chunk boundaries to exercise streaming tar reader
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: chunksToStream([tgzBytes.subarray(0, 17), tgzBytes.subarray(17, 99), tgzBytes.subarray(99)])
        }
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const res1 = await syncCorpus({
      cacheDir: tmpDir,
      minPackages: 5,
      now: 1000,
      fetchImpl: packumentFetch
    })
    assert.equal(res1.skipped, false)
    assert.equal(res1.packageCount, 6)
    assert.equal(res1.etag, 'sha512-fixed')
    assert.equal(tarballDownloads, 1)

    // After TTL expiry, unchanged packument integrity skips re-downloading the 19MB tarball
    const res2 = await syncCorpus({
      cacheDir: tmpDir,
      minPackages: 5,
      now: 1000 + 8 * 24 * 60 * 60 * 1000,
      fetchImpl: packumentFetch
    })
    assert.equal(res2.skipped, true)
    assert.equal(res2.notModified, true)
    assert.equal(tarballDownloads, 1)

    // Primary failure automatically falls back to FALLBACK_CORPUS_URL
    const visited = []
    const fallbackRes = await syncCorpus({
      cacheDir: tmpDir,
      force: true,
      minPackages: 3,
      fetchImpl: async url => {
        visited.push(url)
        if (url === DEFAULT_CORPUS_URL) {
          return { ok: false, status: 502, headers: new Headers() }
        }
        if (url === FALLBACK_CORPUS_URL) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: chunksToStream(['["alpha","beta","gamma"]'])
          }
        }
        throw new Error(`Unexpected URL ${url}`)
      }
    })
    assert.deepEqual(visited, [DEFAULT_CORPUS_URL, FALLBACK_CORPUS_URL])
    assert.equal(fallbackRes.packageCount, 3)

    // Tarball missing names.json and corrupt tar checksum errors
    const noNamesTgz = buildUstarTgz([{ path: 'package/readme.md', data: 'hello' }])
    await assert.rejects(
      () =>
        syncCorpus({
          cacheDir: tmpDir,
          force: true,
          minPackages: 1,
          sourceUrl: 'https://example.test/empty.tgz',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: chunksToStream([noNamesTgz])
          })
        }),
      /did not contain names\.json/
    )

    const badTarGz = zlib.gzipSync(new Uint8Array(512).fill(0x41))
    await assert.rejects(
      () =>
        syncCorpus({
          cacheDir: tmpDir,
          force: true,
          minPackages: 1,
          sourceUrl: 'https://example.test/corrupt.tgz',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: chunksToStream([badTarGz])
          })
        }),
      /checksum/
    )
  })

  it('supports newline-delimited and gzipped corpus streams and surfaces HTTP errors', async () => {
    const gzPayload = zlib.gzipSync(Buffer.from('alpha\n@scoped/skip\nbeta\ngamma'))

    const gzRes = await syncCorpus({
      cacheDir: tmpDir,
      force: true,
      minPackages: 3,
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
          minPackages: 1,
          sourceUrl: 'https://example.test/down.json',
          fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers() })
        }),
      /HTTP 503/
    )

    await assert.rejects(
      () =>
        syncCorpus({
          cacheDir: tmpDir,
          force: true,
          minPackages: 1,
          sourceUrl: 'https://example.test/nobody.json',
          fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: null })
        }),
      /readable stream body/
    )
  })

  it('caches registry HTTP probes, falls back on 405, and retries 429 with Retry-After', async () => {
    const db = await openCache({ cacheDir: tmpDir })
    insertKnownPackages(db, ['already-known'])

    try {
      const inv = await probePackage('dgram', { db })
      assert.equal(inv.status, 'invalid')

      const emptyInv = await probePackage('', { db })
      assert.equal(emptyInv.status, 'invalid')

      const known = await probePackage('already-known', {
        db,
        fetchImpl: async () => {
          throw new Error('should not fetch known package')
        }
      })
      assert.equal(known.status, 'taken')
      assert.equal(known.cached, true)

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
