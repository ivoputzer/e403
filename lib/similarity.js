import { builtinModules } from 'node:module'

const BUILTIN_NAMES = new Set([
  'node_modules',
  'favicon.ico',
  ...builtinModules
    .filter(mod => !mod.startsWith('_'))
    .flatMap(mod => {
      const clean = mod.replace(/^node:/, '').toLowerCase()
      return [clean, clean.split('/')[0]]
    })
])

const AFFIX_TOKENS = new Set(['js', 'node', 'cli'])
const AFFIX_LIST = ['js', 'node', 'cli']

const rangeStmtCache = new WeakMap()
let scratchDp = new Uint16Array(512)

export function isBuiltinName (name) {
  if (typeof name !== 'string') return false
  return BUILTIN_NAMES.has(name.toLowerCase())
}

export function computeStems (lower, normalized) {
  const tokens = lower.split(/[-_.]+/).filter(Boolean)
  if (tokens.length <= 1) return []

  let leadMax = 0
  while (leadMax < tokens.length - 1 && AFFIX_TOKENS.has(tokens[leadMax])) {
    leadMax++
  }

  let trailMin = tokens.length
  while (trailMin > 1 && AFFIX_TOKENS.has(tokens[trailMin - 1])) {
    trailMin--
  }

  if (leadMax === 0 && trailMin === tokens.length) return []

  const stems = new Set()

  const coreStart = Math.min(leadMax, trailMin - 1)
  const coreSlice = tokens.slice(coreStart, trailMin)
  if (coreSlice.length > 0 && coreSlice.length < tokens.length) {
    const core = coreSlice.join('')
    if (core.length > 0 && core !== normalized) stems.add(core)
  }

  for (let start = 0; start <= leadMax; start++) {
    for (let end = tokens.length; end >= trailMin; end--) {
      if (start === 0 && end === tokens.length) continue
      if (start >= end) continue
      const joined = tokens.slice(start, end).join('')
      if (joined.length > 0 && joined !== normalized) {
        stems.add(joined)
      }
    }
  }

  return [...stems]
}

export function normalizeMoniker (name) {
  if (typeof name !== 'string') {
    return {
      name: String(name ?? ''),
      lower: '',
      valid: false,
      reason: 'Package name must be a string',
      normalized: '',
      stems: []
    }
  }

  const lower = name.toLowerCase()

  if (lower.length < 1 || lower.length > 214) {
    return {
      name,
      lower,
      valid: false,
      reason: 'Package name must be between 1 and 214 characters',
      normalized: '',
      stems: []
    }
  }

  if (lower.startsWith('.') || lower.startsWith('_')) {
    return {
      name,
      lower,
      valid: false,
      reason: 'Package name cannot start with "." or "_"',
      normalized: lower.replace(/[-_.]/g, ''),
      stems: []
    }
  }

  if (encodeURIComponent(lower) !== lower || !/^[a-z0-9][a-z0-9._-]*$/.test(lower)) {
    return {
      name,
      lower,
      valid: false,
      reason: 'Package name must be URL-safe unscoped ASCII characters',
      normalized: lower.replace(/[^a-z0-9]/g, ''),
      stems: []
    }
  }

  if (BUILTIN_NAMES.has(lower)) {
    return {
      name,
      lower,
      valid: false,
      reason: `Package name "${lower}" conflicts with a Node.js core module or reserved name`,
      normalized: lower.replace(/[-_.]/g, ''),
      stems: []
    }
  }

  const normalized = lower.replace(/[-_.]/g, '')
  const stems = computeStems(lower, normalized)

  return {
    name,
    lower,
    valid: true,
    reason: null,
    normalized,
    stems
  }
}

export function charsLookalike (a, b) {
  if (a === b) return true
  if ((a === '0' && b === 'o') || (a === 'o' && b === '0')) return true
  if ((a === '1' && (b === 'l' || b === 'i')) || (b === '1' && (a === 'l' || a === 'i'))) return true
  if ((a === '5' && b === 's') || (a === 's' && b === '5')) return true
  if ((a === '2' && b === 'z') || (a === 'z' && b === '2')) return true
  return false
}

export function damerauLevenshtein (a, b, { homoglyphs = true } = {}) {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m

  const eq = homoglyphs ? charsLookalike : (x, y) => x === y
  const width = n + 1
  const required = (m + 1) * width
  if (required > scratchDp.length) {
    scratchDp = new Uint16Array(required * 2)
  }
  const dp = scratchDp

  for (let i = 0; i <= m; i++) dp[i * width] = i
  for (let j = 0; j <= n; j++) dp[j] = j

  for (let i = 1; i <= m; i++) {
    const ca = a[i - 1]
    const row = i * width
    const prevRow = (i - 1) * width
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1]
      const cost = eq(ca, cb) ? 0 : 1
      let best = dp[prevRow + j] + 1
      const ins = dp[row + j - 1] + 1
      if (ins < best) best = ins
      const sub = dp[prevRow + j - 1] + cost
      if (sub < best) best = sub

      if (i > 1 && j > 1 && eq(ca, b[j - 2]) && eq(a[i - 2], cb)) {
        const trans = dp[(i - 2) * width + (j - 2)] + 1
        if (trans < best) best = trans
      }

      dp[row + j] = best
    }
  }

  return dp[m * width + n]
}

function buildLookupKeys (candidateForms) {
  const lookupKeys = new Set()
  for (const form of candidateForms) {
    lookupKeys.add(form)
    for (const affix of AFFIX_LIST) {
      lookupKeys.add(affix + form)
      lookupKeys.add(form + affix)
      for (const suffix of AFFIX_LIST) {
        lookupKeys.add(affix + form + suffix)
      }
    }
  }
  return lookupKeys
}

function collectBlockedFromAffixRows (affixRows, candidateForms, blockedSet) {
  for (const row of affixRows) {
    if (candidateForms.has(row.normalized)) {
      blockedSet.add(row.name)
      continue
    }
    const rowStems = computeStems(row.name.toLowerCase(), row.normalized)
    for (const stem of rowStems) {
      if (candidateForms.has(stem)) {
        blockedSet.add(row.name)
        break
      }
    }
  }
}

function sortCollisionHits (hits) {
  const seen = new Set()
  return hits
    .sort(
      (a, b) =>
        a.dist - b.dist ||
        a.name.length - b.name.length ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    )
    .filter(hit => {
      if (seen.has(hit.name)) return false
      seen.add(hit.name)
      return true
    })
    .map(hit => hit.name)
}

function finalizeSimilarity (candidate, normalized, blockedSet, highCollisions, mediumCollisions, minDistance) {
  let risk = 'clear'
  let collisions = []

  if (blockedSet.size > 0) {
    risk = 'blocked'
    collisions = [...blockedSet].sort()
  } else if (highCollisions.length > 0) {
    risk = 'high'
    collisions = sortCollisionHits(highCollisions)
  } else if (mediumCollisions.length > 0) {
    risk = 'medium'
    collisions = sortCollisionHits(mediumCollisions)
  }

  return {
    candidate,
    valid: true,
    normalized,
    risk,
    minDistance: Number.isFinite(minDistance) ? minDistance : null,
    collisions
  }
}

function getRangeStatement (db) {
  let stmt = rangeStmtCache.get(db)
  if (!stmt) {
    stmt = db.prepare('SELECT name, normalized, length FROM known_packages WHERE length BETWEEN ? AND ?')
    rangeStmtCache.set(db, stmt)
  }
  return stmt
}

function canonChar (ch) {
  if (ch === '0' || ch === 'o') return 'o'
  if (ch === '1' || ch === 'l' || ch === 'i') return '1'
  if (ch === '5' || ch === 's') return 's'
  if (ch === '2' || ch === 'z') return 'z'
  return ch
}

// Returns 0 (all chars lookalike), 1 (1 sub or 1 adjacent transposition), or 2 (>= 2 edits)
function equalLenDist01 (a, b) {
  const m = a.length
  let k = 0
  while (k < m && charsLookalike(a[k], b[k])) k++
  if (k === m) return 0

  // Check single substitution at k
  let subOk = true
  for (let i = k + 1; i < m; i++) {
    if (!charsLookalike(a[i], b[i])) {
      subOk = false
      break
    }
  }
  if (subOk) return 1

  // Check single adjacent transposition at (k, k + 1)
  if (k + 1 < m && charsLookalike(a[k], b[k + 1]) && charsLookalike(a[k + 1], b[k])) {
    for (let i = k + 2; i < m; i++) {
      if (!charsLookalike(a[i], b[i])) return 2
    }
    return 1
  }

  return 2
}

// For longer.length === shorter.length + 1, returns 1 if 1 insertion apart, else 2 (>= 2 edits)
function diffOneDist1 (shorter, longer) {
  let i = 0
  let j = 0
  let skipped = false
  while (i < shorter.length && j < longer.length) {
    if (charsLookalike(shorter[i], longer[j])) {
      i++
      j++
    } else if (!skipped) {
      skipped = true
      j++
    } else {
      return 2
    }
  }
  return 1
}

export function createSimilarityIndex (dbInput, { preloadLengths = [] } = {}) {
  const db = dbInput?.db ?? dbInput
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createSimilarityIndex requires a SQLite DatabaseSync instance')
  }

  const bucketStmt = db.prepare(
    'SELECT name, normalized, length FROM known_packages WHERE length = ?'
  )
  const exactNameStmt = db.prepare('SELECT 1 AS found FROM known_packages WHERE name = ?')
  const affixStmts = new Map()

  const buckets = new Map()
  const knownNamesByLen = new Map()
  const byNormalizedByLen = new Map()

  function getAffixStmt (count) {
    let stmt = affixStmts.get(count)
    if (!stmt) {
      const placeholders = Array.from({ length: count }, () => '?').join(', ')
      stmt = db.prepare(
        `SELECT name, normalized, length FROM known_packages WHERE normalized IN (${placeholders})`
      )
      affixStmts.set(count, stmt)
    }
    return stmt
  }

  function addEntryToEdgeMaps (byFirst, byLast, entry) {
    let firstList = byFirst.get(entry.cFirst)
    if (!firstList) {
      firstList = []
      byFirst.set(entry.cFirst, firstList)
    }
    firstList.push(entry)

    let lastList = byLast.get(entry.cLast)
    if (!lastList) {
      lastList = []
      byLast.set(entry.cLast, lastList)
    }
    lastList.push(entry)
  }

  function ensureBucket (len) {
    if (len < 1) return null
    let bucket = buckets.get(len)
    if (bucket) return bucket

    const rows = bucketStmt.all(len)
    const namesSet = new Set()
    const normMap = new Map()
    const byFirst = new Map()
    const byLast = new Map()
    const entries = new Array(rows.length)

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const norm = r.normalized
      namesSet.add(r.name)
      let list = normMap.get(norm)
      if (!list) {
        list = []
        normMap.set(norm, list)
      }
      list.push(r)
      const entry = {
        name: r.name,
        normalized: norm,
        length: r.length,
        cFirst: canonChar(norm[0]),
        cLast: canonChar(norm[norm.length - 1])
      }
      entries[i] = entry
      addEntryToEdgeMaps(byFirst, byLast, entry)
    }

    bucket = { entries, byFirst, byLast }
    buckets.set(len, bucket)
    knownNamesByLen.set(len, namesSet)
    byNormalizedByLen.set(len, normMap)
    return bucket
  }

  function preload (lengths) {
    for (const len of lengths) {
      if (len >= 1) ensureBucket(len)
    }
  }

  if (preloadLengths.length > 0) {
    preload(preloadLengths)
  }

  function recordKnown (name) {
    const info = normalizeMoniker(name)
    if (!info.valid) return
    const len = info.normalized.length
    const bucket = buckets.get(len)
    if (!bucket) return
    const namesSet = knownNamesByLen.get(len)
    if (namesSet.has(info.lower)) return
    namesSet.add(info.lower)
    const row = { name: info.lower, normalized: info.normalized, length: len }
    const normMap = byNormalizedByLen.get(len)
    let list = normMap.get(info.normalized)
    if (!list) {
      list = []
      normMap.set(info.normalized, list)
    }
    list.push(row)
    const entry = {
      name: info.lower,
      normalized: info.normalized,
      length: len,
      cFirst: canonChar(info.normalized[0]),
      cLast: canonChar(info.normalized[len - 1])
    }
    bucket.entries.push(entry)
    addEntryToEdgeMaps(bucket.byFirst, bucket.byLast, entry)
  }

  function isKnown (lowerName, normalizedLen) {
    const namesSet = knownNamesByLen.get(normalizedLen)
    if (namesSet) {
      return namesSet.has(lowerName)
    }
    return Boolean(exactNameStmt.get(lowerName)?.found)
  }

  function assess (candidate) {
    const info = normalizeMoniker(candidate)
    if (!info.valid) {
      return {
        candidate,
        valid: false,
        reason: info.reason,
        normalized: info.normalized,
        risk: 'invalid',
        minDistance: null,
        collisions: []
      }
    }

    const norm = info.normalized
    const len = norm.length
    const cFirst = canonChar(norm[0])
    const cLast = canonChar(norm[len - 1])
    const candidateForms = new Set([norm, ...info.stems])
    const lookupKeys = buildLookupKeys(candidateForms)

    ensureBucket(len)
    if (len > 1) ensureBucket(len - 1)
    if (len > 2) ensureBucket(len - 2)
    ensureBucket(len + 1)

    const affixRows = []
    const uncachedKeys = []
    for (const key of lookupKeys) {
      const normMap = byNormalizedByLen.get(key.length)
      if (normMap) {
        const hit = normMap.get(key)
        if (hit) affixRows.push(...hit)
      } else {
        uncachedKeys.push(key)
      }
    }

    if (uncachedKeys.length > 0) {
      const dbHits = getAffixStmt(uncachedKeys.length).all(...uncachedKeys)
      if (dbHits.length > 0) affixRows.push(...dbHits)
    }

    const blockedSet = new Set()
    collectBlockedFromAffixRows(affixRows, candidateForms, blockedSet)

    let minDistance = blockedSet.size > 0 ? 0 : Infinity
    const highCollisions = []
    const mediumCollisions = []

    const recordHit = (row, rawHomoDist) => {
      const dist = rawHomoDist === 0 ? 1 : rawHomoDist
      if (dist < minDistance) minDistance = dist

      if (len <= 3) {
        if (dist <= 1 && row.length >= 1 && row.length <= 4) {
          highCollisions.push({ name: row.name, dist })
        }
      } else if (len === 4) {
        if (dist <= 1) {
          highCollisions.push({ name: row.name, dist })
        }
      } else {
        if ((dist <= 1 && row.length >= 3 && row.length <= 5) || rawHomoDist === 0) {
          mediumCollisions.push({ name: row.name, dist })
        }
      }
    }

    // Fast path for length >= 3: any distance <= 1 match in [len - 1, len, len + 1] MUST share
    // either cFirst or cLast.
    if (len >= 3) {
      const nearLengths = [len, len - 1, len + 1]
      for (const bLen of nearLengths) {
        const bucket = ensureBucket(bLen)
        if (!bucket) continue

        const evaluateEdgeList = (list, skipSameFirst) => {
          if (!list) return
          for (let i = 0; i < list.length; i++) {
            const row = list[i]
            if (skipSameFirst && row.cFirst === cFirst) continue
            if (blockedSet.has(row.name)) continue
            if (candidateForms.has(row.normalized)) {
              blockedSet.add(row.name)
              minDistance = 0
              continue
            }

            let rawDist
            if (bLen === len) {
              rawDist = equalLenDist01(norm, row.normalized)
              if (rawDist >= 2 && minDistance > 2) {
                rawDist = damerauLevenshtein(norm, row.normalized, { homoglyphs: true })
              }
            } else if (bLen < len) {
              rawDist = diffOneDist1(row.normalized, norm)
              if (rawDist >= 2 && minDistance > 2) {
                rawDist = damerauLevenshtein(norm, row.normalized, { homoglyphs: true })
              }
            } else {
              rawDist = diffOneDist1(norm, row.normalized)
              if (rawDist >= 2 && minDistance > 2) {
                rawDist = damerauLevenshtein(norm, row.normalized, { homoglyphs: true })
              }
            }

            if (rawDist <= 1 || rawDist < minDistance) {
              recordHit(row, rawDist)
            }
          }
        }

        evaluateEdgeList(bucket.byFirst.get(cFirst), false)
        evaluateEdgeList(bucket.byLast.get(cLast), true)
      }

      // Check len - 2 byFirst purely to establish minDistance <= 2 without touching len + 2
      if (minDistance > 2 && len - 2 >= 1) {
        const minus2 = ensureBucket(len - 2)
        const list = minus2?.byFirst.get(cFirst)
        if (list) {
          for (let i = 0; i < list.length && minDistance > 2; i++) {
            const d = damerauLevenshtein(norm, list[i].normalized, { homoglyphs: true })
            if (d < minDistance) minDistance = d
          }
        }
      }

      // Fallback full window scan ONLY if minDistance is still > 2 (e.g. sparse/empty test DBs)
      if (minDistance > 2) {
        const minL = Math.max(1, len - 2)
        const maxL = len + 2
        for (let bLen = minL; bLen <= maxL; bLen++) {
          const bucket = ensureBucket(bLen)
          if (!bucket) continue
          for (let i = 0; i < bucket.entries.length; i++) {
            const row = bucket.entries[i]
            if (blockedSet.has(row.name)) continue
            const d = damerauLevenshtein(norm, row.normalized, { homoglyphs: true })
            const dist = d === 0 ? 1 : d
            if (dist < minDistance) minDistance = dist
          }
        }
      }

      return finalizeSimilarity(
        candidate,
        norm,
        blockedSet,
        highCollisions,
        mediumCollisions,
        minDistance
      )
    }

    // Short 1..2 char candidates (small buckets, scan directly)
    const minL = Math.max(1, len - 2)
    const maxL = len + 2
    for (let bLen = minL; bLen <= maxL; bLen++) {
      const bucket = ensureBucket(bLen)
      if (!bucket) continue
      for (let i = 0; i < bucket.entries.length; i++) {
        const row = bucket.entries[i]
        if (blockedSet.has(row.name)) continue
        if (candidateForms.has(row.normalized)) {
          blockedSet.add(row.name)
          minDistance = 0
          continue
        }
        const rawHomoDist = damerauLevenshtein(norm, row.normalized, { homoglyphs: true })
        recordHit(row, rawHomoDist)
      }
    }

    return finalizeSimilarity(
      candidate,
      norm,
      blockedSet,
      highCollisions,
      mediumCollisions,
      minDistance
    )
  }

  return {
    preload,
    recordKnown,
    isKnown,
    assess
  }
}

export function assessSimilarity (candidate, dbInput) {
  const info = normalizeMoniker(candidate)
  if (!info.valid) {
    return {
      candidate,
      valid: false,
      reason: info.reason,
      normalized: info.normalized,
      risk: 'invalid',
      minDistance: null,
      collisions: []
    }
  }

  const db = dbInput?.db ?? dbInput
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('assessSimilarity requires a SQLite DatabaseSync instance')
  }

  const len = info.normalized.length
  const candidateForms = new Set([info.normalized, ...info.stems])
  const keyList = [...buildLookupKeys(candidateForms)]
  const placeholders = keyList.map(() => '?').join(', ')
  const affixRows = db
    .prepare(`SELECT name, normalized, length FROM known_packages WHERE normalized IN (${placeholders})`)
    .all(...keyList)

  const blockedSet = new Set()
  collectBlockedFromAffixRows(affixRows, candidateForms, blockedSet)

  const minLen = Math.max(1, len - 2)
  const maxLen = len + 2
  const nearbyRows = getRangeStatement(db).all(minLen, maxLen)

  let minDistance = blockedSet.size > 0 ? 0 : Infinity
  const highCollisions = []
  const mediumCollisions = []

  for (const row of nearbyRows) {
    if (blockedSet.has(row.name)) continue

    if (candidateForms.has(row.normalized)) {
      blockedSet.add(row.name)
      minDistance = 0
      continue
    }

    const rawHomoDist = damerauLevenshtein(info.normalized, row.normalized, { homoglyphs: true })
    const dist = rawHomoDist === 0 ? 1 : rawHomoDist

    if (dist < minDistance) {
      minDistance = dist
    }

    if (len <= 3) {
      if (dist <= 1 && row.length >= 1 && row.length <= 4) {
        highCollisions.push({ name: row.name, dist })
      }
    } else if (len === 4) {
      if (dist <= 1) {
        highCollisions.push({ name: row.name, dist })
      }
    } else {
      if ((dist <= 1 && row.length >= 3 && row.length <= 5) || rawHomoDist === 0) {
        mediumCollisions.push({ name: row.name, dist })
      }
    }
  }

  return finalizeSimilarity(
    candidate,
    info.normalized,
    blockedSet,
    highCollisions,
    mediumCollisions,
    minDistance
  )
}
