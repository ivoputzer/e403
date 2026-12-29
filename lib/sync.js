import {
  DEFAULT_PROBE_TTL_MS,
  DEFAULT_SYNC_TTL_MS,
  abortCorpusStage,
  beginCorpusStage,
  commitCorpusStage,
  countKnownPackages,
  countStagedPackages,
  getMeta,
  getProbe,
  insertStagedPackages,
  isKnownPackage,
  isValidUnscopedPackage,
  openCache,
  setMeta,
  setProbe
} from './cache.js'
import { normalizeMoniker } from './similarity.js'

export const DEFAULT_CORPUS_URL = 'https://registry.npmjs.org/all-the-package-names/latest'
export const FALLBACK_CORPUS_URL =
  'https://media.githubusercontent.com/media/nice-registry/all-the-package-names/master/names.json'
export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org'
export const DEFAULT_MIN_PACKAGES = 100_000

const TAR_BLOCK_SIZE = 512
const MAX_PACKUMENT_BYTES = 2 * 1024 * 1024
const GIT_LFS_POINTER_RE = /^version\s+https?:\/\/git-lfs\.github\.com\/spec\/v1\b/i
const HTML_BODY_RE = /^(?:<!doctype\b|<html\b)/i
const TARBALL_URL_RE = /\.(?:tgz|tar\.gz)(?:[?#].*)?$/i
const GZIP_URL_RE = /\.gz(?:[?#].*)?$/i

const utf8Decoder = new TextDecoder()

function isZeroTarBlock (block) {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function readNullTerminated (buf, offset, maxLen) {
  let end = offset
  const limit = offset + maxLen
  while (end < limit && buf[end] !== 0) end++
  return utf8Decoder.decode(buf.subarray(offset, end))
}

function parseTarSize (buf, offset, len) {
  if ((buf[offset] & 0x80) !== 0) {
    let val = 0
    for (let i = 1; i < len; i++) {
      val = val * 256 + buf[offset + i]
    }
    return val
  }
  const str = readNullTerminated(buf, offset, len).trim()
  if (str.length === 0) return 0
  if (!/^[0-7]+$/.test(str)) {
    throw new Error(`Invalid USTAR size field: "${str}"`)
  }
  return Number.parseInt(str, 8)
}

function verifyTarChecksum (header) {
  const storedRaw = readNullTerminated(header, 148, 8).trim()
  if (!/^[0-7]+$/.test(storedRaw)) return false
  const stored = Number.parseInt(storedRaw, 8)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    const byte = i >= 148 && i < 156 ? 32 : header[i]
    unsignedSum += byte
    signedSum += byte > 127 ? byte - 256 : byte
  }
  return stored === unsignedSum || stored === signedSum
}

function defaultTarEntryMatch (entryPath) {
  return (
    entryPath === 'package/names.json' ||
    entryPath === 'names.json' ||
    entryPath.endsWith('/names.json')
  )
}

export function extractTarEntryStream (byteStream, isMatch = defaultTarEntryMatch) {
  const reader = byteStream.getReader()
  let stash = null
  let found = false
  let remaining = 0

  async function readExact (n) {
    const out = new Uint8Array(n)
    let filled = 0
    while (filled < n) {
      let chunk = stash
      stash = null
      if (!chunk || chunk.byteLength === 0) {
        const { value, done } = await reader.read()
        if (done) {
          if (filled === 0) return null
          throw new Error('Unexpected EOF while reading USTAR header')
        }
        chunk = value
      }
      const take = Math.min(chunk.byteLength, n - filled)
      out.set(chunk.subarray(0, take), filled)
      filled += take
      if (chunk.byteLength > take) {
        stash = chunk.subarray(take)
      }
    }
    return out
  }

  async function skipBytes (n) {
    let left = n
    while (left > 0) {
      if (stash && stash.byteLength > 0) {
        if (stash.byteLength <= left) {
          left -= stash.byteLength
          stash = null
        } else {
          stash = stash.subarray(left)
          left = 0
        }
        continue
      }
      const { value, done } = await reader.read()
      if (done) {
        throw new Error('Unexpected EOF while skipping USTAR entry')
      }
      stash = value
    }
  }

  async function locateTargetEntry () {
    while (true) {
      const header = await readExact(TAR_BLOCK_SIZE)
      if (header === null || isZeroTarBlock(header)) {
        throw new Error('Tarball archive did not contain names.json')
      }
      if (!verifyTarChecksum(header)) {
        throw new Error('Invalid USTAR header checksum in corpus tarball')
      }
      const name = readNullTerminated(header, 0, 100)
      const prefix = readNullTerminated(header, 345, 155)
      const fullPath = prefix ? `${prefix}/${name}` : name
      const size = parseTarSize(header, 124, 12)
      const typeflag = header[156]
      const isRegular = typeflag === 0 || typeflag === 48

      if (isRegular && isMatch(fullPath)) {
        found = true
        remaining = size
        return
      }

      const padded = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE
      await skipBytes(padded)
    }
  }

  return new ReadableStream({
    async pull (controller) {
      if (!found) {
        await locateTargetEntry()
      }
      if (remaining === 0) {
        controller.close()
        await reader.cancel()
        return
      }
      let chunk = stash
      stash = null
      if (!chunk || chunk.byteLength === 0) {
        const { value, done } = await reader.read()
        if (done) {
          throw new Error('Unexpected EOF while reading USTAR entry payload')
        }
        chunk = value
      }
      if (chunk.byteLength <= remaining) {
        remaining -= chunk.byteLength
        controller.enqueue(chunk)
      } else {
        controller.enqueue(chunk.subarray(0, remaining))
        remaining = 0
      }
      if (remaining === 0) {
        controller.close()
        await reader.cancel()
      }
    },
    async cancel () {
      await reader.cancel()
    }
  })
}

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

function assertNotPointerOrHtml (trimmedPrefix) {
  if (GIT_LFS_POINTER_RE.test(trimmedPrefix)) {
    throw new Error('Upstream corpus returned a Git LFS pointer instead of package names')
  }
  if (HTML_BODY_RE.test(trimmedPrefix)) {
    throw new Error('Upstream corpus returned an HTML document instead of package names')
  }
}

export async function * streamPackageNames (readableStream) {
  const textStream = readableStream.pipeThrough(new TextDecoderStream())

  let mode = null // 'json_array' | 'lines'
  let sniffBuffer = ''
  let inString = false
  let escaped = false
  let unicodeRemaining = 0
  let unicodeHex = ''
  let partial = ''

  function * processText (text) {
    let pos = 0

    if (mode === 'lines') {
      const combined = partial + text
      const lines = combined.split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim().replace(/^"|"[,]?$/g, '')
        if (line && line !== '[' && line !== ']') {
          yield line
        }
      }
      return
    }

    while (pos < text.length) {
      if (!inString) {
        const openQuote = text.indexOf('"', pos)
        if (openQuote === -1) break
        inString = true
        partial = ''
        pos = openQuote + 1
        continue
      }

      if (unicodeRemaining > 0) {
        while (pos < text.length && unicodeRemaining > 0) {
          unicodeHex += text[pos++]
          unicodeRemaining--
        }
        if (unicodeRemaining === 0) {
          partial += String.fromCharCode(Number.parseInt(unicodeHex, 16) || 0)
          unicodeHex = ''
        }
        continue
      }

      if (escaped) {
        const escChar = text[pos++]
        escaped = false
        if (escChar === 'u') {
          unicodeRemaining = 4
          unicodeHex = ''
        } else {
          partial += decodeJsonEscape(escChar)
        }
        continue
      }

      const closeQuote = text.indexOf('"', pos)
      const backslash = text.indexOf('\\', pos)

      if (closeQuote !== -1 && (backslash === -1 || closeQuote < backslash)) {
        const value = partial + text.slice(pos, closeQuote)
        partial = ''
        inString = false
        pos = closeQuote + 1
        if (value.length > 0) {
          yield value
        }
      } else if (backslash !== -1) {
        partial += text.slice(pos, backslash)
        escaped = true
        pos = backslash + 1
      } else {
        partial += text.slice(pos)
        break
      }
    }
  }

  for await (const chunk of textStream) {
    if (!chunk) continue

    if (mode === null) {
      sniffBuffer += chunk
      const trimmedIdx = sniffBuffer.search(/\S/)
      if (trimmedIdx === -1) {
        sniffBuffer = ''
        continue
      }
      const trimmed = sniffBuffer.slice(trimmedIdx)
      if (trimmed[0] === '[') {
        mode = 'json_array'
        sniffBuffer = ''
        yield * processText(trimmed)
        continue
      }
      // Wait for at least 64 chars or a newline before committing to line mode so LFS/HTML headers are intact
      if (trimmed.length < 64 && !trimmed.includes('\n')) {
        continue
      }
      assertNotPointerOrHtml(trimmed)
      mode = 'lines'
      sniffBuffer = ''
      yield * processText(trimmed)
      continue
    }

    yield * processText(chunk)
  }

  if (mode === null && sniffBuffer.trim().length > 0) {
    const trimmed = sniffBuffer.trimStart()
    assertNotPointerOrHtml(trimmed)
    mode = trimmed[0] === '[' ? 'json_array' : 'lines'
    yield * processText(trimmed)
  }

  if (mode === 'lines' && partial.trim()) {
    const line = partial.trim().replace(/^"|"[,]?$/g, '')
    if (line && line !== '[' && line !== ']') {
      yield line
    }
  }
}

function isAsciiWhitespace (byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

async function openCorpusSource (url, { force, canReuseEtag, storedEtag, fetchImpl }) {
  const headers = {
    accept: 'application/json, application/octet-stream, text/plain, */*'
  }
  if (!force && canReuseEtag && storedEtag) {
    headers['if-none-match'] = storedEtag
  }

  const res = await fetchImpl(url, { headers })

  if (res.status === 304 && canReuseEtag) {
    return { notModified: true, etag: storedEtag, stream: null }
  }

  if (!res.ok) {
    throw new Error(`Corpus download failed with HTTP ${res.status} from ${url}`)
  }

  if (!res.body) {
    throw new Error(`Corpus response from ${url} did not contain a readable stream body`)
  }

  const responseEtag = res.headers?.get?.('etag') ?? ''

  if (TARBALL_URL_RE.test(url)) {
    const decompressed = res.body.pipeThrough(new DecompressionStream('gzip'))
    return {
      notModified: false,
      etag: responseEtag,
      stream: extractTarEntryStream(decompressed)
    }
  }

  if (GZIP_URL_RE.test(url)) {
    return {
      notModified: false,
      etag: responseEtag,
      stream: res.body.pipeThrough(new DecompressionStream('gzip'))
    }
  }

  // Peek first non-whitespace byte to distinguish an npm packument `{ dist: { tarball } }` from `[...]` or lines
  const reader = res.body.getReader()
  const peeked = []
  let firstNonWs = null
  let totalPeeked = 0

  while (firstNonWs === null) {
    const { value, done } = await reader.read()
    if (done) break
    if (!value || value.byteLength === 0) continue
    peeked.push(value)
    totalPeeked += value.byteLength
    for (let i = 0; i < value.byteLength; i++) {
      if (!isAsciiWhitespace(value[i])) {
        firstNonWs = value[i]
        break
      }
    }
  }

  if (firstNonWs === 0x7b /* '{' */) {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalPeeked += value.byteLength
      if (totalPeeked > MAX_PACKUMENT_BYTES) {
        await reader.cancel()
        throw new Error(`Metadata response from ${url} exceeded ${MAX_PACKUMENT_BYTES} bytes`)
      }
      peeked.push(value)
    }

    const merged = new Uint8Array(totalPeeked)
    let offset = 0
    for (const part of peeked) {
      merged.set(part, offset)
      offset += part.byteLength
    }

    const packument = JSON.parse(utf8Decoder.decode(merged))
    const tarballUrl = packument?.dist?.tarball
    if (typeof tarballUrl !== 'string' || tarballUrl.length === 0) {
      throw new Error(`Metadata response from ${url} did not contain dist.tarball`)
    }

    const metaToken =
      responseEtag || packument?.dist?.integrity || packument?.dist?.shasum || packument?.version || ''

    if (
      !force &&
      canReuseEtag &&
      storedEtag &&
      (storedEtag === metaToken ||
        storedEtag === packument?.dist?.integrity ||
        storedEtag === packument?.dist?.shasum)
    ) {
      return { notModified: true, etag: storedEtag, stream: null }
    }

    const tarRes = await fetchImpl(tarballUrl, {
      headers: { accept: 'application/octet-stream, */*' }
    })
    if (!tarRes.ok) {
      throw new Error(`Corpus tarball download failed with HTTP ${tarRes.status} from ${tarballUrl}`)
    }
    if (!tarRes.body) {
      throw new Error(`Corpus tarball response from ${tarballUrl} did not contain a readable stream body`)
    }

    const decompressed = tarRes.body.pipeThrough(new DecompressionStream('gzip'))
    return {
      notModified: false,
      etag: metaToken || tarRes.headers?.get?.('etag') || '',
      stream: extractTarEntryStream(decompressed)
    }
  }

  let replayIdx = 0
  const replayStream = new ReadableStream({
    async pull (controller) {
      if (replayIdx < peeked.length) {
        controller.enqueue(peeked[replayIdx++])
        return
      }
      const { value, done } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      controller.enqueue(value)
    },
    async cancel () {
      await reader.cancel()
    }
  })

  return {
    notModified: false,
    etag: responseEtag,
    stream: replayStream
  }
}

function countStreamBytes (readableStream, onBytes) {
  return readableStream.pipeThrough(
    new TransformStream({
      transform (chunk, controller) {
        if (chunk?.byteLength) {
          onBytes(chunk.byteLength)
        }
        controller.enqueue(chunk)
      }
    })
  )
}

async function ingestFromUrl (url, db, {
  force,
  canReuseEtag,
  storedEtag,
  existingCount,
  minPackages,
  batchSize,
  fetchImpl,
  now,
  onProgress
}) {
  const startedAt = performance.now()
  let bytes = 0
  const emitProgress = (phase, inserted) => {
    if (typeof onProgress === 'function') {
      onProgress({
        phase,
        inserted,
        packages: inserted,
        bytes,
        elapsedMs: Math.round(performance.now() - startedAt)
      })
    }
  }

  emitProgress('resolving', 0)

  const opened = await openCorpusSource(url, {
    force,
    canReuseEtag,
    storedEtag,
    fetchImpl
  })

  if (opened.notModified) {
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

  beginCorpusStage(db)
  try {
    let batch = []
    let inserted = 0

    const countedStream = countStreamBytes(opened.stream, delta => {
      bytes += delta
    })

    for await (const pkgName of streamPackageNames(countedStream)) {
      if (!isValidUnscopedPackage(pkgName)) continue
      batch.push(pkgName)
      if (batch.length >= batchSize) {
        inserted += insertStagedPackages(db, batch)
        batch = []
        emitProgress('syncing', inserted)
      }
    }

    if (batch.length > 0) {
      inserted += insertStagedPackages(db, batch)
      emitProgress('syncing', inserted)
    }

    const stagedCount = countStagedPackages(db)
    if (stagedCount < minPackages) {
      throw new Error(
        `Corpus sync from ${url} yielded only ${stagedCount} valid unscoped packages (minimum required: ${minPackages})`
      )
    }

    emitProgress('indexing', inserted)

    const etagToSave = opened.etag || (canReuseEtag ? storedEtag : '') || ''
    const packageCount = commitCorpusStage(db, {
      lastSyncAt: now,
      etag: etagToSave
    })

    return {
      skipped: false,
      notModified: false,
      inserted,
      packageCount,
      etag: etagToSave || null,
      lastSyncAt: now
    }
  } catch (err) {
    abortCorpusStage(db)
    throw err
  }
}

export async function syncCorpus (options = {}) {
  const {
    force = false,
    sourceUrl,
    fallbackUrl,
    ttlMs = DEFAULT_SYNC_TTL_MS,
    minPackages = DEFAULT_MIN_PACKAGES,
    batchSize = 10_000,
    fetchImpl = globalThis.fetch,
    now = Date.now(),
    onProgress
  } = options

  if (!Number.isInteger(minPackages) || minPackages < 0) {
    throw new RangeError(`minPackages must be a non-negative integer (received ${minPackages})`)
  }

  const primaryUrl = sourceUrl || DEFAULT_CORPUS_URL
  const secondaryUrl =
    sourceUrl
      ? (fallbackUrl || null)
      : (fallbackUrl === undefined ? FALLBACK_CORPUS_URL : fallbackUrl)

  const ownsDb = !options.db
  const db = options.db ?? (await openCache(options))

  try {
    const lastSyncRaw = getMeta(db, 'last_sync_at')
    const lastSyncAt = lastSyncRaw ? Number(lastSyncRaw) : null
    const metaCountRaw = getMeta(db, 'package_count')
    const metaCount = metaCountRaw ? Number(metaCountRaw) : 0
    const storedEtag = getMeta(db, 'etag')
    const existingCount = countKnownPackages(db)

    const meetsFloor = existingCount >= minPackages && metaCount >= minPackages

    if (!force && meetsFloor && lastSyncAt !== null && now - lastSyncAt < ttlMs) {
      return {
        skipped: true,
        notModified: false,
        inserted: 0,
        packageCount: existingCount,
        etag: storedEtag,
        lastSyncAt
      }
    }

    try {
      return await ingestFromUrl(primaryUrl, db, {
        force,
        canReuseEtag: meetsFloor,
        storedEtag,
        existingCount,
        minPackages,
        batchSize,
        fetchImpl,
        now,
        onProgress
      })
    } catch (primaryErr) {
      if (!secondaryUrl || secondaryUrl === primaryUrl) {
        throw primaryErr
      }
      return await ingestFromUrl(secondaryUrl, db, {
        force: true,
        canReuseEtag: false,
        storedEtag: null,
        existingCount,
        minPackages,
        batchSize,
        fetchImpl,
        now,
        onProgress
      })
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
