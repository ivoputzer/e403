import { DatabaseSync } from 'node:sqlite'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_SYNC_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_PROBE_TTL_MS = 24 * 60 * 60 * 1000
export const VALID_PROBE_STATUSES = new Set([
  'free',
  'taken',
  'blocked_e403',
  'reserved_by_me',
  'invalid'
])

const UNSCOPED_PACKAGE_RE = /^[a-z0-9][a-z0-9._-]{0,213}$/

export function isValidUnscopedPackage (name) {
  return typeof name === 'string' && UNSCOPED_PACKAGE_RE.test(name)
}

export function resolveCacheDir (options = {}) {
  if (options.cacheDir) return path.resolve(options.cacheDir)
  if (process.env.E403_CACHE_DIR) return path.resolve(process.env.E403_CACHE_DIR)
  return path.join(os.homedir(), '.cache', 'e403')
}

export function resolveDbPath (options = {}) {
  if (options.dbPath) return path.resolve(options.dbPath)
  return path.join(resolveCacheDir(options), 'registry.sqlite')
}

export function unwrapDb (dbInput) {
  const db = dbInput?.db ?? dbInput
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Expected an active node:sqlite DatabaseSync instance')
  }
  return db
}

export function initDatabase (db) {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS known_packages (
      name TEXT PRIMARY KEY,
      normalized TEXT NOT NULL,
      length INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_known_packages_normalized ON known_packages(normalized);
    CREATE INDEX IF NOT EXISTS idx_known_packages_length ON known_packages(length);

    CREATE TABLE IF NOT EXISTS probes (
      name TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('free', 'taken', 'blocked_e403', 'reserved_by_me', 'invalid')),
      http_code INTEGER,
      conflict_hint TEXT,
      checked_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
  return db
}

export async function openCache (options = {}) {
  const dbPath = resolveDbPath(options)
  await mkdir(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  initDatabase(db)
  Object.defineProperty(db, 'dbPath', {
    value: dbPath,
    enumerable: false,
    configurable: true
  })
  return db
}

export function toPackageRow (name) {
  if (!isValidUnscopedPackage(name)) return null
  const normalized = name.replace(/[-_.]/g, '')
  return {
    name,
    normalized,
    length: normalized.length
  }
}

function insertRowsIntoTable (db, tableName, names) {
  const insertStmt = db.prepare(
    `INSERT OR REPLACE INTO ${tableName} (name, normalized, length) VALUES (?, ?, ?)`
  )
  let count = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const rawName of names) {
      const row = toPackageRow(rawName)
      if (!row) continue
      insertStmt.run(row.name, row.normalized, row.length)
      count++
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return count
}

export function insertKnownPackages (dbInput, names) {
  const db = unwrapDb(dbInput)
  return insertRowsIntoTable(db, 'known_packages', names)
}

export function beginCorpusStage (dbInput) {
  const db = unwrapDb(dbInput)
  db.exec(`
    DROP TABLE IF EXISTS known_packages_staging;
    CREATE TABLE known_packages_staging (
      name TEXT PRIMARY KEY,
      normalized TEXT NOT NULL,
      length INTEGER NOT NULL
    );
  `)
}

export function insertStagedPackages (dbInput, names) {
  const db = unwrapDb(dbInput)
  return insertRowsIntoTable(db, 'known_packages_staging', names)
}

export function countStagedPackages (dbInput) {
  const db = unwrapDb(dbInput)
  const row = db.prepare('SELECT COUNT(*) AS count FROM known_packages_staging').get()
  return Number(row?.count ?? 0)
}

export function abortCorpusStage (dbInput) {
  const db = unwrapDb(dbInput)
  db.exec('DROP TABLE IF EXISTS known_packages_staging')
}

export function commitCorpusStage (dbInput, { lastSyncAt, etag }) {
  const db = unwrapDb(dbInput)
  const preservedProbes = db
    .prepare("SELECT name FROM probes WHERE status IN ('taken', 'reserved_by_me')")
    .all()

  db.exec('BEGIN IMMEDIATE')
  try {
    if (preservedProbes.length > 0) {
      const stageInsert = db.prepare(
        'INSERT OR IGNORE INTO known_packages_staging (name, normalized, length) VALUES (?, ?, ?)'
      )
      for (const probe of preservedProbes) {
        const row = toPackageRow(probe.name)
        if (row) {
          stageInsert.run(row.name, row.normalized, row.length)
        }
      }
    }

    db.exec(`
      DROP TABLE IF EXISTS known_packages;
      ALTER TABLE known_packages_staging RENAME TO known_packages;
      CREATE INDEX idx_known_packages_normalized ON known_packages(normalized);
      CREATE INDEX idx_known_packages_length ON known_packages(length);
    `)

    const countRow = db.prepare('SELECT COUNT(*) AS count FROM known_packages').get()
    const finalCount = Number(countRow?.count ?? 0)

    const metaStmt = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    metaStmt.run('last_sync_at', String(lastSyncAt))
    metaStmt.run('package_count', String(finalCount))
    if (etag) {
      metaStmt.run('etag', String(etag))
    } else {
      db.prepare("DELETE FROM meta WHERE key = 'etag'").run()
    }

    db.exec('COMMIT')
    return finalCount
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function isKnownPackage (dbInput, name) {
  const db = unwrapDb(dbInput)
  const row = db.prepare('SELECT 1 AS found FROM known_packages WHERE name = ?').get(name)
  return Boolean(row?.found)
}

export function countKnownPackages (dbInput) {
  const db = unwrapDb(dbInput)
  const row = db.prepare('SELECT COUNT(*) AS count FROM known_packages').get()
  return Number(row?.count ?? 0)
}

export function getMeta (dbInput, key) {
  const db = unwrapDb(dbInput)
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row ? row.value : null
}

export function setMeta (dbInput, key, value) {
  const db = unwrapDb(dbInput)
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(value))
}

export function getProbe (dbInput, name, { ttlMs = DEFAULT_PROBE_TTL_MS, now = Date.now() } = {}) {
  const db = unwrapDb(dbInput)
  const row = db
    .prepare('SELECT name, status, http_code, conflict_hint, checked_at FROM probes WHERE name = ?')
    .get(name)
  if (!row) return null
  if (Number.isFinite(ttlMs) && now - row.checked_at >= ttlMs) {
    return null
  }
  return {
    name: row.name,
    status: row.status,
    httpCode: row.http_code ?? null,
    conflictHint: row.conflict_hint ?? null,
    checkedAt: row.checked_at
  }
}

export function setProbe (
  dbInput,
  { name, status, httpCode = null, conflictHint = null, checkedAt = Date.now() }
) {
  if (!VALID_PROBE_STATUSES.has(status)) {
    throw new RangeError(`Invalid probe status: "${status}"`)
  }
  const db = unwrapDb(dbInput)
  db.prepare(
    'INSERT OR REPLACE INTO probes (name, status, http_code, conflict_hint, checked_at) VALUES (?, ?, ?, ?, ?)'
  ).run(name, status, httpCode, conflictHint, checkedAt)

  if (status === 'taken' || status === 'reserved_by_me') {
    const pkgRow = toPackageRow(name)
    if (pkgRow) {
      db.prepare(
        'INSERT OR REPLACE INTO known_packages (name, normalized, length) VALUES (?, ?, ?)'
      ).run(pkgRow.name, pkgRow.normalized, pkgRow.length)
    }
  }
}
