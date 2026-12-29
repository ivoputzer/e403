import { DEFAULT_PROBE_TTL_MS, openCache, unwrapDb } from './cache.js'
import { createSimilarityIndex } from './similarity.js'
import { probePackage } from './sync.js'

const ALPHA = 'abcdefghijklmnopqrstuvwxyz'
const DIGITS = '0123456789'
const ALNUM = ALPHA + DIGITS
const CONSONANTS = 'bcdfghjklmnpqrstvwxz'
const VOWELS = 'aeiou'

function gcd (a, b) {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y !== 0) {
    const t = x % y
    x = y
    y = t
  }
  return x
}

function chooseCoprimeStep (total, seed = 0xe403) {
  if (total <= 1) return 1
  let step = (Math.floor(total * 0.61803398875) + (seed % total)) % total
  if (step <= 0) step = 1
  while (gcd(step, total) !== 1) {
    step = (step + 1) % total
    if (step === 0) step = 1
  }
  return step
}

function expandCharClass (expr) {
  const chars = new Set()
  for (let i = 0; i < expr.length; i++) {
    if (i + 2 < expr.length && expr[i + 1] === '-') {
      const start = expr.charCodeAt(i)
      const end = expr.charCodeAt(i + 2)
      const lo = Math.min(start, end)
      const hi = Math.max(start, end)
      for (let code = lo; code <= hi; code++) {
        chars.add(String.fromCharCode(code))
      }
      i += 2
    } else {
      chars.add(expr[i])
    }
  }
  return [...chars].join('')
}

function buildPronounceableSlots (len) {
  const slots = []
  for (let i = 0; i < len; i++) {
    slots.push(i % 2 === 0 ? CONSONANTS : VOWELS)
  }
  return slots
}

function buildCharsetSlots (len, charset) {
  if (charset === 'pronounceable') {
    return buildPronounceableSlots(len)
  }
  if (charset === 'alnum') {
    const slots = [ALPHA]
    for (let i = 1; i < len; i++) {
      slots.push(ALNUM)
    }
    return slots
  }
  if (charset === 'alpha') {
    return Array.from({ length: len }, () => ALPHA)
  }
  throw new RangeError(`Unsupported charset "${charset}". Expected alpha, alnum, or pronounceable.`)
}

function parsePatternToSlotGroups (pattern, charset) {
  const lower = pattern.toLowerCase()
  const basePool = charset === 'alnum' ? ALNUM : ALPHA
  const tokens = []

  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i]
    if (ch === '?') {
      tokens.push({ type: 'pool', value: basePool })
    } else if (ch === '#') {
      tokens.push({ type: 'pool', value: DIGITS })
    } else if (ch === '*') {
      tokens.push({ type: 'star' })
    } else if (ch === '[') {
      const close = lower.indexOf(']', i + 1)
      if (close === -1) {
        throw new Error(`Unclosed character class in pattern "${pattern}"`)
      }
      const pool = expandCharClass(lower.slice(i + 1, close))
      if (!pool) {
        throw new Error(`Empty character class in pattern "${pattern}"`)
      }
      tokens.push({ type: 'pool', value: pool })
      i = close
    } else {
      tokens.push({ type: 'literal', value: ch })
    }
  }

  const starCount = tokens.filter(t => t.type === 'star').length
  if (starCount > 1) {
    throw new Error(`Pattern "${pattern}" may contain at most one "*" wildcard`)
  }

  if (starCount === 0) {
    return [
      tokens.map((tok, idx) => {
        if (tok.type === 'literal') return tok.value
        if (idx === 0 && tok.value === ALNUM) return ALPHA
        return tok.value
      })
    ]
  }

  const fixedLen = tokens.length - 1
  const minStar = Math.max(1, 2 - fixedLen)
  const maxStar = Math.max(minStar, Math.min(4, Math.max(6 - fixedLen, 2)))
  const groups = []

  for (let starLen = minStar; starLen <= maxStar; starLen++) {
    const slots = []
    for (const tok of tokens) {
      if (tok.type === 'literal') {
        slots.push(tok.value)
      } else if (tok.type === 'pool') {
        slots.push(tok.value)
      } else {
        const starSlots = charset === 'pronounceable'
          ? buildPronounceableSlots(starLen)
          : Array.from({ length: starLen }, () => basePool)
        slots.push(...starSlots)
      }
    }
    if (slots.length > 0 && slots[0] === ALNUM) {
      slots[0] = ALPHA
    }
    groups.push(slots)
  }

  return groups
}

function * iterateSlots (slots, seed = 0xe403) {
  if (slots.length === 0) return
  let total = 1
  for (const pool of slots) {
    total *= pool.length
  }
  if (total === 0) return

  const step = chooseCoprimeStep(total, seed)
  const offset = seed % total

  for (let k = 0; k < total; k++) {
    let idx = (offset + k * step) % total
    let word = ''
    for (let s = slots.length - 1; s >= 0; s--) {
      const pool = slots[s]
      const charIdx = idx % pool.length
      word = pool[charIdx] + word
      idx = Math.floor(idx / pool.length)
    }
    yield word
  }
}

export function * generateCandidates (options = {}) {
  const {
    pattern,
    prefix,
    suffix,
    length,
    pronounceable = false,
    seed = 0xe403
  } = options

  const charset = pronounceable ? 'pronounceable' : (options.charset ?? 'alpha')

  let slotGroups = []

  if (pattern) {
    slotGroups = parsePatternToSlotGroups(pattern, charset)
  } else if (prefix || suffix) {
    const pre = (prefix ?? '').toLowerCase()
    const suf = (suffix ?? '').toLowerCase()
    const fixedLen = pre.length + suf.length
    const varLen = length !== undefined
      ? Math.max(1, Number(length) - fixedLen)
      : Math.max(2, 6 - fixedLen)
    const preSlots = [...pre]
    const sufSlots = [...suf]
    const midSlots = buildCharsetSlots(varLen, charset)
    if (preSlots.length > 0 && charset === 'alnum') {
      midSlots[0] = ALNUM
    }
    slotGroups = [[...preSlots, ...midSlots, ...sufSlots]]
  } else {
    const targetLen = length !== undefined ? Number(length) : 4
    if (!Number.isInteger(targetLen) || targetLen < 2 || targetLen > 6) {
      throw new RangeError(`Candidate length must be an integer between 2 and 6 (received ${length})`)
    }
    slotGroups = [buildCharsetSlots(targetLen, charset)]

    if (charset === 'pronounceable' && targetLen === 4) {
      slotGroups.push([CONSONANTS, VOWELS, 'lnrstmpk', 'dfkstpxz'])
      slotGroups.push([CONSONANTS, VOWELS, DIGITS, DIGITS])
    } else if (charset === 'pronounceable' && targetLen === 3) {
      slotGroups.push([CONSONANTS, VOWELS, DIGITS])
    }
  }

  const seen = new Set()
  for (let g = 0; g < slotGroups.length; g++) {
    for (const candidate of iterateSlots(slotGroups[g], seed + g * 97)) {
      if (seen.has(candidate)) continue
      seen.add(candidate)
      yield candidate
    }
  }
}

export class TokenBucket {
  #capacity
  #tokens
  #refillPerMs
  #lastRefill
  #nowFn
  #sleepFn
  #chain = Promise.resolve()

  constructor ({
    ratePerSecond = 20,
    capacity = ratePerSecond,
    nowFn = () => Date.now(),
    sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms))
  } = {}) {
    this.#capacity = Math.max(1, capacity)
    this.#tokens = this.#capacity
    this.#refillPerMs = Math.max(0.001, ratePerSecond / 1000)
    this.#nowFn = nowFn
    this.#sleepFn = sleepFn
    this.#lastRefill = this.#nowFn()
  }

  acquire () {
    const next = this.#chain.then(() => this.#acquireOne())
    this.#chain = next.catch(() => {})
    return next
  }

  async #acquireOne () {
    const now = this.#nowFn()
    const elapsed = Math.max(0, now - this.#lastRefill)
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsed * this.#refillPerMs)
    this.#lastRefill = now

    if (this.#tokens >= 1) {
      this.#tokens -= 1
      return
    }

    const waitMs = Math.ceil((1 - this.#tokens) / this.#refillPerMs)
    await this.#sleepFn(waitMs)
    this.#lastRefill = this.#nowFn()
    this.#tokens = 0
  }
}

function preloadProbeMap (dbInput, { ttlMs = DEFAULT_PROBE_TTL_MS, now = Date.now() } = {}) {
  const db = unwrapDb(dbInput)
  const rows = db
    .prepare('SELECT name, status, http_code, conflict_hint, checked_at FROM probes')
    .all()
  const map = new Map()
  for (const row of rows) {
    if (Number.isFinite(ttlMs) && now - row.checked_at >= ttlMs) {
      continue
    }
    map.set(row.name, {
      name: row.name,
      status: row.status,
      httpCode: row.http_code ?? null,
      conflictHint: row.conflict_hint ?? null,
      checkedAt: row.checked_at
    })
  }
  return map
}

function evaluateOffline (candidate, simIndex, probeMap, { force, includeRisky }) {
  const similarity = simIndex.assess(candidate)

  if (!similarity.valid) {
    return {
      done: true,
      accepted: false,
      result: {
        candidate,
        valid: false,
        normalized: similarity.normalized,
        status: 'invalid',
        risk: 'invalid',
        minDistance: null,
        collisions: [],
        httpCode: null,
        conflictHint: similarity.reason,
        cached: true
      }
    }
  }

  const lower = candidate.toLowerCase()

  if (!force) {
    const cachedProbe = probeMap.get(lower)
    if (cachedProbe) {
      const risky = similarity.risk === 'blocked' || similarity.risk === 'high'
      const overrideBlocked = cachedProbe.status === 'free' && risky && !includeRisky
      const effectiveStatus = overrideBlocked ? 'blocked_e403' : cachedProbe.status
      const accepted =
        (effectiveStatus === 'free' || effectiveStatus === 'reserved_by_me') &&
        (!risky || includeRisky)
      return {
        done: true,
        accepted,
        result: {
          candidate: lower,
          valid: true,
          normalized: similarity.normalized,
          status: effectiveStatus,
          risk: similarity.risk,
          minDistance: similarity.minDistance,
          collisions: similarity.collisions,
          httpCode: cachedProbe.httpCode,
          conflictHint: overrideBlocked
            ? similarity.collisions.join(',')
            : cachedProbe.conflictHint,
          cached: true
        }
      }
    }

    if (simIndex.isKnown(lower, similarity.normalized.length)) {
      return {
        done: true,
        accepted: false,
        result: {
          candidate: lower,
          valid: true,
          normalized: similarity.normalized,
          status: 'taken',
          risk: similarity.risk,
          minDistance: similarity.minDistance,
          collisions: similarity.collisions,
          httpCode: null,
          conflictHint: null,
          cached: true
        }
      }
    }
  }

  if ((similarity.risk === 'blocked' || similarity.risk === 'high') && !includeRisky) {
    return {
      done: true,
      accepted: false,
      result: {
        candidate: lower,
        valid: true,
        normalized: similarity.normalized,
        status: 'blocked_e403',
        risk: similarity.risk,
        minDistance: similarity.minDistance,
        collisions: similarity.collisions,
        httpCode: null,
        conflictHint: similarity.collisions.join(','),
        cached: true
      }
    }
  }

  return {
    done: false,
    lower,
    similarity
  }
}

async function runPool (items, concurrency, worker) {
  const results = new Array(items.length)
  let nextIndex = 0

  async function runner () {
    while (nextIndex < items.length) {
      const i = nextIndex++
      results[i] = await worker(items[i], i)
    }
  }

  const count = Math.min(Math.max(1, concurrency), items.length)
  const workers = Array.from({ length: count }, () => runner())
  await Promise.all(workers)
  return results
}

export async function scanCandidates (options = {}) {
  const {
    candidates,
    limit = 50,
    concurrency = 6,
    ratePerSecond = 25,
    includeRisky = false,
    force = false,
    probeTtlMs,
    registryUrl,
    fetchImpl = globalThis.fetch,
    now = Date.now(),
    sleepImpl,
    onProgress
  } = options

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer (received ${limit})`)
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer (received ${concurrency})`)
  }

  const ownsDb = !options.db
  const db = options.db ?? (await openCache(options))
  const bucket = new TokenBucket({
    ratePerSecond,
    capacity: Math.max(concurrency, ratePerSecond),
    sleepFn: sleepImpl
  })

  try {
    const simIndex = createSimilarityIndex(db)
    const probeMap = force ? new Map() : preloadProbeMap(db, { ttlMs: probeTtlMs, now })

    // Explicit candidate list mode (`e403 check ...`)
    if (Array.isArray(candidates)) {
      const selected = options.limit !== undefined ? candidates.slice(0, limit) : candidates
      const pending = []
      const output = new Array(selected.length)
      let freeCount = 0

      if (typeof onProgress === 'function') {
        onProgress({
          mode: 'check',
          phase: 'screening',
          total: selected.length,
          screened: 0,
          probed: 0,
          pendingTotal: 0,
          free: 0,
          current: null
        })
      }

      for (let i = 0; i < selected.length; i++) {
        const offline = evaluateOffline(selected[i], simIndex, probeMap, {
          force,
          includeRisky
        })
        if (offline.done) {
          output[i] = offline.result
          if (offline.result.status === 'free') freeCount++
        } else {
          pending.push({ index: i, lower: offline.lower, similarity: offline.similarity })
        }
      }

      if (pending.length > 0) {
        let probed = 0
        await runPool(pending, concurrency, async item => {
          if (typeof onProgress === 'function') {
            onProgress({
              mode: 'check',
              phase: 'probing',
              total: selected.length,
              screened: selected.length,
              probed,
              pendingTotal: pending.length,
              free: freeCount,
              current: item.lower
            })
          }
          await bucket.acquire()
          const probe = await probePackage(item.lower, {
            db,
            force,
            probeTtlMs,
            registryUrl,
            fetchImpl,
            now,
            sleepImpl
          })
          probed++
          if (probe.status === 'taken') {
            simIndex.recordKnown(item.lower)
          } else if (probe.status === 'free') {
            freeCount++
          }
          probeMap.set(item.lower, probe)
          output[item.index] = {
            candidate: item.lower,
            valid: true,
            normalized: item.similarity.normalized,
            status: probe.status,
            risk: item.similarity.risk,
            minDistance: item.similarity.minDistance,
            collisions: item.similarity.collisions,
            httpCode: probe.httpCode,
            conflictHint: probe.conflictHint,
            cached: probe.cached
          }
          if (typeof onProgress === 'function') {
            onProgress({
              mode: 'check',
              phase: 'probing',
              total: selected.length,
              screened: selected.length,
              probed,
              pendingTotal: pending.length,
              free: freeCount,
              current: item.lower
            })
          }
        })
      }

      return output
    }

    // Generator scan mode (`e403 scan ...`)
    if (typeof onProgress === 'function') {
      onProgress({
        mode: 'scan',
        phase: 'preloading',
        limit,
        screened: 0,
        probed: 0,
        free: 0,
        current: null
      })
    }

    const results = []
    const iterator = generateCandidates(options)
    let exhausted = false
    let screened = 0
    let probed = 0

    while (results.length < limit && !exhausted) {
      const needed = limit - results.length
      const toVerify = []

      while (
        results.length + toVerify.length < limit &&
        toVerify.length < Math.max(concurrency, needed)
      ) {
        const step = iterator.next()
        if (step.done) {
          exhausted = true
          break
        }
        screened++
        const offline = evaluateOffline(step.value, simIndex, probeMap, {
          force,
          includeRisky
        })
        if (offline.done) {
          if (offline.accepted) {
            results.push(offline.result)
          }
        } else {
          toVerify.push({ lower: offline.lower, similarity: offline.similarity })
        }

        if (
          typeof onProgress === 'function' &&
          (screened % 100 === 0 || results.length >= limit)
        ) {
          onProgress({
            mode: 'scan',
            phase: 'scanning',
            limit,
            screened,
            probed,
            free: results.length,
            current: null
          })
        }
      }

      if (toVerify.length === 0) continue

      const verified = await runPool(toVerify, concurrency, async item => {
        if (typeof onProgress === 'function') {
          onProgress({
            mode: 'scan',
            phase: 'scanning',
            limit,
            screened,
            probed,
            free: results.length,
            current: item.lower
          })
        }
        await bucket.acquire()
        const probe = await probePackage(item.lower, {
          db,
          force,
          probeTtlMs,
          registryUrl,
          fetchImpl,
          now,
          sleepImpl
        })
        probed++
        if (probe.status === 'taken') {
          simIndex.recordKnown(item.lower)
        }
        probeMap.set(item.lower, probe)
        return {
          candidate: item.lower,
          valid: true,
          normalized: item.similarity.normalized,
          status: probe.status,
          risk: item.similarity.risk,
          minDistance: item.similarity.minDistance,
          collisions: item.similarity.collisions,
          httpCode: probe.httpCode,
          conflictHint: probe.conflictHint,
          cached: probe.cached
        }
      })

      for (const entry of verified) {
        if (entry.status === 'free' && results.length < limit) {
          results.push(entry)
        }
      }

      if (typeof onProgress === 'function') {
        onProgress({
          mode: 'scan',
          phase: 'scanning',
          limit,
          screened,
          probed,
          free: results.length,
          current: null
        })
      }
    }

    return results
  } finally {
    if (ownsDb) {
      db.close()
    }
  }
}
