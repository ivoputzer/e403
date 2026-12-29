import {
  DEFAULT_PROBE_TTL_MS,
  DEFAULT_SYNC_TTL_MS,
  countKnownPackages,
  getMeta,
  getProbe,
  insertKnownPackages,
  isKnownPackage,
  openCache,
  setMeta,
  setProbe
} from './cache.js'
import { normalizeMoniker } from './similarity.js'

export const DEFAULT_CORPUS_URL =
  'https://raw.githubusercontent.com/nice-registry/all-the-package-names/master/names.json'
export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org'

function decodeJsonEscape (ch) {
  switch (ch) {
    case '"':
      return '"'
    case '\\':
      return '\\'
    case '/':
      return '/'
    case 'b':
      return '\b'
    case 'f':
      return '\f'
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    default:
      return ch
  }
}

export async function * streamPackageNames (readableStream) {
  const textStream = readableStream.pipeThrough(new TextDecoderStream())

  let mode = null // 'json_array' | 'lines'
  let inString = false
  let escaped = false
  let unicodeRemaining = 0
  let unicodeHex = ''
  let partial = ''

  for await (const chunk of textStream) {
    if (!chunk) continue
    let pos = 0

    if (mode === null) {
      const trimmedIdx = chunk.search(/\S/)
      if (trimmedIdx === -1) continue
      mode = chunk[trimmedIdx] === '[' ? 'json_array' : 'lines'
      pos = trimmedIdx
    }

    if (mode === 'lines') {
      const combined = partial + chunk.slice(pos)
      const lines = combined.split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim().replace(/^"|"[,]?$/g, '')
        if (line && line !== '[' && line !== ']') {
          yield line
        }
      }
      continue
    }

    while (pos < chunk.length) {
      if (!inString) {
        const openQuote = chunk.indexOf('"', pos)
        if (openQuote === -1) break
        inString = true
        partial = ''
        pos = openQuote + 1
        continue
      }

      if (unicodeRemaining > 0) {
        while (pos < chunk.length && unicodeRemaining > 0) {
          unicodeHex += chunk[pos++]
          unicodeRemaining--
        }
        if (unicodeRemaining === 0) {
          partial += String.fromCharCode(Number.parseInt(unicodeHex, 16) || 0)
          unicodeHex = ''
        }
        continue
      }

      if (escaped) {
        const escChar = chunk[pos++]
        escaped = false
        if (escChar === 'u') {
          unicodeRemaining = 4
          unicodeHex = ''
        } else {
          partial += decodeJsonEscape(escChar)
        }
        continue
      }

      const closeQuote = chunk.indexOf('"', pos)
      const backslash = chunk.indexOf('\\', pos)

      if (closeQuote !== -1 && (backslash === -1 || closeQuote < backslash)) {
        const value = partial + chunk.slice(pos, closeQuote)
        partial = ''
        inString = false
        pos = closeQuote + 1
        if (value.length > 0) {
          yield value
        }
      } else if (backslash !== -1) {
        partial += chunk.slice(pos, backslash)
        escaped = true
        pos = backslash + 1
      } else {
        partial += chunk.slice(pos)
        break
      }
    }
  }

  if (mode === 'lines' && partial.trim()) {
    const line = partial.trim().replace(/^"|"[,]?$/g, '')
    if (line && line !== '[' && line !== ']') {
      yield line
    }
  }
}

export async function syncCorpus (options = {}) {
  const {
    force = false,
    sourceUrl = DEFAULT_CORPUS_URL,
    ttlMs = DEFAULT_SYNC_TTL_MS,
    batchSize = 5000,
    fetchImpl = globalThis.fetch,
    now = Date.now(),
    onProgress
  } = options

  const ownsDb = !options.db
  const db = options.db ?? (await openCache(options))

  try {
    const lastSyncRaw = getMeta(db, 'last_sync_at')
    const lastSyncAt = lastSyncRaw ? Number(lastSyncRaw) : null
    const storedEtag = getMeta(db, 'etag')
    const existingCount = countKnownPackages(db)

    if (!force && lastSyncAt !== null && now - lastSyncAt < ttlMs && existingCount > 0) {
      return {
        skipped: true,
        notModified: false,
        inserted: 0,
        packageCount: existingCount,
        etag: storedEtag,
        lastSyncAt
      }
    }

    const headers = {
      accept: 'application/json, text/plain, */*'
    }
    if (!force && storedEtag) {
      headers['if-none-match'] = storedEtag
    }

    const res = await fetchImpl(sourceUrl, { headers })

    if (res.status === 304) {
      setMeta(db, 'last_sync_at', now)
      return {
        skipped: true,
        notModified: true,
        inserted: 0,
        packageCount: existingCount,
        etag: storedEtag,
        lastSyncAt: now
      }
    }

    if (!res.ok) {
      throw new Error(`Corpus download failed with HTTP ${res.status} from ${sourceUrl}`)
    }

    if (!res.body) {
      throw new Error(`Corpus response from ${sourceUrl} did not contain a readable stream body`)
    }

    let bodyStream = res.body
    if (sourceUrl.endsWith('.gz')) {
      bodyStream = bodyStream.pipeThrough(new DecompressionStream('gzip'))
    }

    let batch = []
    let inserted = 0

    for await (const pkgName of streamPackageNames(bodyStream)) {
      if (pkgName.startsWith('@') || pkgName.includes('/')) continue
      batch.push(pkgName)
      if (batch.length >= batchSize) {
        inserted += insertKnownPackages(db, batch)
        batch = []
        if (typeof onProgress === 'function') {
          onProgress({ inserted })
        }
      }
    }

    if (batch.length > 0) {
      inserted += insertKnownPackages(db, batch)
      if (typeof onProgress === 'function') {
        onProgress({ inserted })
      }
    }

    const packageCount = countKnownPackages(db)
    const etag = res.headers?.get?.('etag') ?? storedEtag ?? ''

    setMeta(db, 'last_sync_at', now)
    setMeta(db, 'package_count', packageCount)
    if (etag) {
      setMeta(db, 'etag', etag)
    }

    return {
      skipped: false,
      notModified: false,
      inserted,
      packageCount,
      etag: etag || null,
      lastSyncAt: now
    }
  } finally {
    if (ownsDb) {
      db.close()
    }
  }
}

function defaultSleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseRetryAfterMs (headerValue, attempt) {
  if (headerValue) {
    const seconds = Number(headerValue)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 30_000)
    }
  }
  return Math.min(250 * 2 ** attempt, 5000)
}

export async function probePackage (name, options = {}) {
  const {
    force = false,
    probeTtlMs = DEFAULT_PROBE_TTL_MS,
    registryUrl = DEFAULT_REGISTRY_URL,
    fetchImpl = globalThis.fetch,
    now = Date.now(),
    maxRetries = 3,
    sleepImpl = defaultSleep
  } = options

  const ownsDb = !options.db
  const db = options.db ?? (await openCache(options))

  try {
    const info = normalizeMoniker(name)
    if (!info.valid) {
      if (info.lower.length > 0) {
        setProbe(db, {
          name: info.lower,
          status: 'invalid',
          httpCode: null,
          conflictHint: info.reason,
          checkedAt: now
        })
      }
      return {
        name: info.lower || String(name ?? ''),
        status: 'invalid',
        httpCode: null,
        conflictHint: info.reason,
        checkedAt: now,
        cached: false
      }
    }

    if (!force) {
      const cached = getProbe(db, info.lower, { ttlMs: probeTtlMs, now })
      if (cached) {
        return { ...cached, cached: true }
      }

      if (isKnownPackage(db, info.lower)) {
        return {
          name: info.lower,
          status: 'taken',
          httpCode: null,
          conflictHint: null,
          checkedAt: now,
          cached: true
        }
      }
    }

    const url = `${registryUrl.replace(/\/+$/, '')}/${encodeURIComponent(info.lower)}`
    let method = 'HEAD'

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetchImpl(url, {
        method,
        headers: {
          accept: 'application/vnd.npm.install-v1+json, application/json'
        }
      })

      if (res.status === 405 && method === 'HEAD') {
        method = 'GET'
        attempt--
        continue
      }

      if (res.status === 429) {
        if (attempt < maxRetries) {
          const delayMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), attempt)
          await sleepImpl(delayMs)
          continue
        }
        throw new Error(`Registry probe for "${info.lower}" exceeded rate-limit retry budget`)
      }

      if (res.status === 404) {
        setProbe(db, {
          name: info.lower,
          status: 'free',
          httpCode: 404,
          conflictHint: null,
          checkedAt: now
        })
        return {
          name: info.lower,
          status: 'free',
          httpCode: 404,
          conflictHint: null,
          checkedAt: now,
          cached: false
        }
      }

      if (res.status === 200) {
        setProbe(db, {
          name: info.lower,
          status: 'taken',
          httpCode: 200,
          conflictHint: null,
          checkedAt: now
        })
        return {
          name: info.lower,
          status: 'taken',
          httpCode: 200,
          conflictHint: null,
          checkedAt: now,
          cached: false
        }
      }

      throw new Error(`Registry probe for "${info.lower}" returned unexpected HTTP ${res.status}`)
    }
  } finally {
    if (ownsDb) {
      db.close()
    }
  }
}
