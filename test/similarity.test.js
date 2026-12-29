import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'
import {
  assessSimilarity,
  charsLookalike,
  computeStems,
  createSimilarityIndex,
  damerauLevenshtein,
  insertKnownPackages,
  isBuiltinName,
  normalizeMoniker,
  openCache
} from '../index.js'

describe('offline moniker-similarity & E403 risk engine', () => {
  let tmpDir
  let db

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e403-sim-'))
    db = await openCache({ cacheDir: tmpDir })
  })

  afterEach(async () => {
    db.close()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('validates npm naming rules and Node.js core builtinModules', () => {
    assert.equal(isBuiltinName('dgram'), true)
    assert.equal(isBuiltinName('sqlite'), true)
    assert.equal(isBuiltinName('fs'), true)
    assert.equal(isBuiltinName('tls'), true)
    assert.equal(isBuiltinName('mqwire'), false)
    assert.equal(isBuiltinName(null), false)

    assert.equal(normalizeMoniker(42).valid, false)
    assert.equal(normalizeMoniker('').valid, false)
    assert.equal(normalizeMoniker('a'.repeat(215)).valid, false)
    assert.equal(normalizeMoniker('.hidden').valid, false)
    assert.equal(normalizeMoniker('_private').valid, false)
    assert.equal(normalizeMoniker('@scope/pkg').valid, false)
    assert.equal(normalizeMoniker('bad name!').valid, false)
    assert.equal(normalizeMoniker('-leading').valid, false)
    assert.equal(normalizeMoniker('dgram').valid, false)
    assert.equal(normalizeMoniker('sqlite').valid, false)

    const dgramRisk = assessSimilarity('dgram', db)
    assert.equal(dgramRisk.valid, false)
    assert.equal(dgramRisk.risk, 'invalid')
    assert.equal(dgramRisk.minDistance, null)
    assert.deepEqual(dgramRisk.collisions, [])
  })

  it('normalizes punctuation and strips js/node/cli prefix and suffix stems', () => {
    assert.equal(normalizeMoniker('m-test').normalized, 'mtest')
    assert.equal(normalizeMoniker('m.test').normalized, 'mtest')
    assert.equal(normalizeMoniker('m_test').normalized, 'mtest')
    assert.equal(normalizeMoniker('mtest').normalized, 'mtest')

    assert.deepEqual(normalizeMoniker('foo-js').stems, ['foo'])
    assert.deepEqual(normalizeMoniker('foo.js').stems, ['foo'])
    assert.deepEqual(normalizeMoniker('node-foo').stems, ['foo'])
    assert.equal(normalizeMoniker('node-foo-cli').stems[0], 'foo')
    assert.deepEqual(computeStems('plain', 'plain'), [])
    assert.deepEqual(computeStems('m-test', 'mtest'), [])
  })

  it('computes Damerau-Levenshtein edit distance with transpositions and homoglyphs', () => {
    assert.equal(charsLookalike('0', 'o'), true)
    assert.equal(charsLookalike('1', 'l'), true)
    assert.equal(charsLookalike('1', 'i'), true)
    assert.equal(charsLookalike('5', 's'), true)
    assert.equal(charsLookalike('2', 'z'), true)
    assert.equal(charsLookalike('i', 'l'), false)

    assert.equal(damerauLevenshtein('abc', 'abc'), 0)
    assert.equal(damerauLevenshtein('', 'abc'), 3)
    assert.equal(damerauLevenshtein('abc', ''), 3)
    assert.equal(damerauLevenshtein('ab', 'ba'), 1)
    assert.equal(damerauLevenshtein('mq5', 'qm5'), 1)
    assert.equal(damerauLevenshtein('mq5', 'ms'), 1)
    assert.equal(damerauLevenshtein('mq5', 'qs'), 1)
    assert.equal(damerauLevenshtein('mq5', 'ms', { homoglyphs: false }), 2)
  })

  it('flags mq5, qos2, m-test, dgram, and clears mqwire, zp64, tz60, e403', () => {
    insertKnownPackages(db, [
      'mqtt',
      'md5',
      'ms',
      'qs',
      'q',
      'qos',
      'm.test',
      'foo',
      'node-bar.js',
      'mocha',
      'lodash',
      'zp',
      'tz',
      'wire'
    ])

    // 1. mq5 vs ['mqtt', 'md5', 'ms', 'qs', 'q'] => 'high' risk
    const mq5 = assessSimilarity('mq5', db)
    assert.equal(mq5.risk, 'high')
    assert.equal(mq5.minDistance, 1)
    assert.ok(mq5.collisions.includes('md5'))
    assert.ok(mq5.collisions.includes('ms'))
    assert.ok(mq5.collisions.includes('qs'))

    // 2. qos2 vs ['qos'] => 'high' risk
    const qos2 = assessSimilarity('qos2', db)
    assert.equal(qos2.risk, 'high')
    assert.equal(qos2.minDistance, 1)
    assert.deepEqual(qos2.collisions, ['qos'])

    // 3. m-test vs ['m.test'] => 'blocked'
    const mTest = assessSimilarity('m-test', db)
    assert.equal(mTest.risk, 'blocked')
    assert.equal(mTest.minDistance, 0)
    assert.deepEqual(mTest.collisions, ['m.test'])

    // 4. Stripped affix matches in both directions => 'blocked'
    const fooJs = assessSimilarity('foo-js', db)
    assert.equal(fooJs.risk, 'blocked')
    assert.deepEqual(fooJs.collisions, ['foo'])

    const bar = assessSimilarity('bar', db)
    assert.equal(bar.risk, 'blocked')
    assert.deepEqual(bar.collisions, ['node-bar.js'])

    // 5. 5+ char candidates with short-package distance 1 or full homoglyph => 'medium'
    const m0cha = assessSimilarity('m0cha', { db })
    assert.equal(m0cha.risk, 'medium')
    assert.ok(m0cha.collisions.includes('mocha'))

    const lodashLookalike = assessSimilarity('10da5h', db)
    assert.equal(lodashLookalike.risk, 'medium')
    assert.ok(lodashLookalike.collisions.includes('lodash'))

    // 6. Clear candidates: mqwire, zp64, tz60, e403
    for (const clearName of ['mqwire', 'zp64', 'tz60', 'e403']) {
      const res = assessSimilarity(clearName, db)
      assert.equal(res.valid, true)
      assert.equal(res.risk, 'clear', `expected ${clearName} to be clear`)
      assert.deepEqual(res.collisions, [])
    }

    // 7. Preloaded SimilarityIndex matches single-query assessSimilarity 1:1
    const index = createSimilarityIndex(db, { preloadLengths: [2, 3, 4] })
    for (const sample of [
      'mq5',
      'qos2',
      'm-test',
      'foo-js',
      'bar',
      'm0cha',
      '10da5h',
      'dgram',
      'mqwire',
      'zp64',
      'tz60',
      'e403'
    ]) {
      assert.deepEqual(index.assess(sample), assessSimilarity(sample, db))
    }

    assert.equal(index.isKnown('mqtt', 4), true)
    assert.equal(index.isKnown('fresh4', 6), false)
    index.recordKnown('fresh4')
    index.preload([6])
    index.recordKnown('fresh6')
    assert.equal(index.isKnown('fresh6', 6), true)
    assert.throws(() => createSimilarityIndex(null), TypeError)
  })

  it('handles empty database and rejects missing database handle', () => {
    const res = assessSimilarity('mqwire', db)
    assert.equal(res.risk, 'clear')
    assert.equal(res.minDistance, null)

    assert.throws(() => assessSimilarity('mqwire', null), TypeError)
  })
})
