import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  TokenBucket,
  generateCandidates,
  insertKnownPackages,
  openCache,
  scanCandidates,
  setProbe
} from '../index.js'

describe('candidate generator, offline filter, and rate-limited scanner', () => {
  let tmpDir
  let db

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e403-scan-'))
    db = await openCache({ cacheDir: tmpDir })
    insertKnownPackages(db, ['mqtt', 'md5', 'ms', 'qs', 'q', 'qos', 'm.test', 'takenpkg'])
  })

  afterEach(async () => {
    db.close()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('generates candidates across pattern, prefix, suffix, and pronounceable modes', () => {
    const patterned = [...generateCandidates({ pattern: '[a-b]#wire', charset: 'alnum' })]
    assert.equal(patterned.length, 20)
    assert.ok(patterned.every(w => /^[ab][0-9]wire$/.test(w)))

    const mixedClass = [...generateCandidates({ pattern: '[a-bz]wire', charset: 'alpha' })]
    assert.equal(mixedClass.length, 3)

    const starred = [...generateCandidates({ pattern: 'mq*', pronounceable: true })].slice(0, 15)
    assert.equal(starred.length, 15)
    assert.ok(starred.every(w => w.startsWith('mq') && w.length >= 3))

    const prefixed = [...generateCandidates({ prefix: 'mlx-', length: 6, charset: 'alnum' })].slice(0, 10)
    assert.equal(prefixed.length, 10)
    assert.ok(prefixed.every(w => w.startsWith('mlx-') && w.length === 6))

    const suffixed = [...generateCandidates({ suffix: 'wire' })].slice(0, 10)
    assert.equal(suffixed.length, 10)
    assert.ok(suffixed.every(w => w.endsWith('wire') && w.length === 6))

    const pron = [...generateCandidates({ length: 4, pronounceable: true })].slice(0, 20)
    assert.equal(pron.length, 20)
    assert.ok(pron.every(w => w.length === 4))

    assert.throws(() => [...generateCandidates({ length: 1 })], RangeError)
    assert.throws(() => [...generateCandidates({ length: 7 })], RangeError)
    assert.throws(() => [...generateCandidates({ charset: 'emoji' })], RangeError)
    assert.throws(() => [...generateCandidates({ pattern: '[abc' })], /Unclosed/)
    assert.throws(() => [...generateCandidates({ pattern: '[]wire' })], /Empty/)
    assert.throws(() => [...generateCandidates({ pattern: 'a*b*c' })], /at most one/)
  })

  it('paces requests via TokenBucket when burst capacity is consumed', async () => {
    let clock = 1000
    const sleeps = []
    const bucket = new TokenBucket({
      ratePerSecond: 10,
      capacity: 2,
      nowFn: () => clock,
      sleepFn: async ms => {
        sleeps.push(ms)
        clock += ms
      }
    })

    await bucket.acquire()
    await bucket.acquire()
    await bucket.acquire()
    assert.deepEqual(sleeps, [100])

    const realBucket = new TokenBucket({ ratePerSecond: 500, capacity: 1 })
    await realBucket.acquire()
    await realBucket.acquire()
  })

  it('checks explicit candidate lists offline first and probes only surviving clear names', async () => {
    setProbe(db, { name: 'cachedfree', status: 'free', httpCode: 404, checkedAt: 10_000 })

    const fetched = []
    const results = await scanCandidates({
      db,
      now: 10_500,
      candidates: [
        'mq5',
        'qos2',
        'm-test',
        'dgram',
        'takenpkg',
        'cachedfree',
        'mqwire',
        'zp64',
        'tz60',
        'remotetaken'
      ],
      fetchImpl: async url => {
        const pkg = decodeURIComponent(url.split('/').pop())
        fetched.push(pkg)
        return {
          status: pkg === 'remotetaken' ? 200 : 404,
          headers: new Headers()
        }
      }
    })

    // Only clear uncached candidates should hit network
    assert.deepEqual(fetched.sort(), ['mqwire', 'remotetaken', 'tz60', 'zp64'])

    const byName = Object.fromEntries(results.map(r => [r.candidate, r]))
    assert.equal(byName.mq5.status, 'blocked_e403')
    assert.equal(byName.mq5.risk, 'high')
    assert.equal(byName.qos2.status, 'blocked_e403')
    assert.equal(byName['m-test'].risk, 'blocked')
    assert.equal(byName.dgram.status, 'invalid')
    assert.equal(byName.takenpkg.status, 'taken')
    assert.equal(byName.cachedfree.status, 'free')
    assert.equal(byName.cachedfree.cached, true)
    assert.equal(byName.mqwire.status, 'free')
    assert.equal(byName.zp64.status, 'free')
    assert.equal(byName.tz60.status, 'free')
    assert.equal(byName.remotetaken.status, 'taken')

    // With includeRisky: true, high-risk candidates are also probed
    const riskyProbe = await scanCandidates({
      db,
      candidates: ['qos2'],
      includeRisky: true,
      fetchImpl: async () => ({ status: 404, headers: new Headers() })
    })
    assert.equal(riskyProbe[0].status, 'free')
    assert.equal(riskyProbe[0].risk, 'high')
  })

  it('scans generated patterns until limit of verified free names is reached', async () => {
    setProbe(db, { name: 'aawire', status: 'free', httpCode: 404, checkedAt: 1000 })

    const events = []
    let counter = 0
    const found = await scanCandidates({
      cacheDir: tmpDir,
      pattern: '??wire',
      limit: 5,
      concurrency: 3,
      now: 1100,
      onProgress: p => events.push(p),
      fetchImpl: async () => {
        counter++
        // Simulate every 3rd candidate already existing on npm
        return {
          status: counter % 3 === 0 ? 200 : 404,
          headers: new Headers()
        }
      }
    })

    assert.equal(found.length, 5)
    assert.ok(found.every(entry => entry.status === 'free' && entry.candidate.endsWith('wire')))
    assert.equal(events[0].phase, 'preloading')
    assert.ok(events.some(e => e.phase === 'scanning' && e.probed > 0))

    await assert.rejects(() => scanCandidates({ db, limit: 0 }), RangeError)
    await assert.rejects(() => scanCandidates({ db, concurrency: 0 }), RangeError)
  })
})
