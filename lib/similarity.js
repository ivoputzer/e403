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

  // Core stem (both leading and trailing affixes stripped) first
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
  const dp = new Uint16Array((m + 1) * width)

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

function getRangeStatement (db) {
  let stmt = rangeStmtCache.get(db)
  if (!stmt) {
    stmt = db.prepare('SELECT name, normalized, length FROM known_packages WHERE length BETWEEN ? AND ?')
    rangeStmtCache.set(db, stmt)
  }
  return stmt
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

  // Build indexed lookup keys for exact normalized + single/chained js/node/cli affix matches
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

  const keyList = [...lookupKeys]
  const placeholders = keyList.map(() => '?').join(', ')
  const affixRows = db
    .prepare(`SELECT name, normalized, length FROM known_packages WHERE normalized IN (${placeholders})`)
    .all(...keyList)

  const blockedSet = new Set()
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
    // Reserve distance 0 strictly for exact normalized/stem matches; pure homoglyphs count as distance 1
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

  const sortHits = hits => {
    const seen = new Set()
    return hits
      .sort((a, b) => a.dist - b.dist || a.name.length - b.name.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .filter(hit => {
        if (seen.has(hit.name)) return false
        seen.add(hit.name)
        return true
      })
      .map(hit => hit.name)
  }

  let risk = 'clear'
  let collisions = []

  if (blockedSet.size > 0) {
    risk = 'blocked'
    collisions = [...blockedSet].sort()
  } else if (highCollisions.length > 0) {
    risk = 'high'
    collisions = sortHits(highCollisions)
  } else if (mediumCollisions.length > 0) {
    risk = 'medium'
    collisions = sortHits(mediumCollisions)
  }

  return {
    candidate,
    valid: true,
    normalized: info.normalized,
    risk,
    minDistance: Number.isFinite(minDistance) ? minDistance : null,
    collisions
  }
}
