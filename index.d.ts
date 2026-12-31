import type { ChildProcess } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'

export type ProbeStatus = 'free' | 'taken' | 'blocked_e403' | 'reserved_by_me' | 'invalid'
export type SimilarityRisk = 'clear' | 'medium' | 'high' | 'blocked' | 'invalid'
export type CandidateCharset = 'alpha' | 'alnum' | 'pronounceable'
export type RepoVisibility = 'public' | 'private'

export interface CacheOptions {
  cacheDir?: string
  dbPath?: string
}

export type CacheDatabase = DatabaseSync & {
  readonly dbPath?: string
}

export interface PackageRow {
  name: string
  normalized: string
  length: number
}

export interface ProbeRecord {
  name: string
  status: ProbeStatus
  httpCode: number | null
  conflictHint: string | null
  checkedAt: number
}

export interface ProbeResult extends ProbeRecord {
  cached: boolean
}

export interface NormalizedMoniker {
  name: string
  lower: string
  valid: boolean
  reason: string | null
  normalized: string
  stems: string[]
}

export interface SimilarityAssessment {
  candidate: string
  valid: boolean
  reason?: string | null
  normalized: string
  risk: SimilarityRisk
  minDistance: number | null
  collisions: string[]
}

export interface SimilarityIndex {
  preload (lengths: Iterable<number>): void
  recordKnown (name: string): void
  isKnown (lowerName: string, normalizedLen: number): boolean
  assess (candidate: string): SimilarityAssessment
}

export interface SpinnerWriteStream {
  isTTY?: boolean
  columns?: number
  write (chunk: string): boolean | void
}

export interface SpinnerOptions {
  stream?: SpinnerWriteStream
  quiet?: boolean
  ci?: boolean
  intervalMs?: number
  text?: string
  signalTarget?: NodeJS.EventEmitter | null
  exitOnSigint?: boolean
  exit?: (code: number) => void
}

export interface Spinner {
  readonly enabled: boolean
  readonly active: boolean
  readonly text: string
  tick (): void
  update (text: string): void
  stop (): void
  [Symbol.dispose] (): void
}

export interface SyncProgress {
  phase: 'resolving' | 'syncing' | 'indexing'
  inserted: number
  packages: number
  bytes: number
  elapsedMs: number
}

export interface SyncCorpusOptions extends CacheOptions {
  db?: DatabaseSync
  force?: boolean
  sourceUrl?: string
  fallbackUrl?: string | null
  ttlMs?: number
  minPackages?: number
  batchSize?: number
  fetchImpl?: typeof fetch
  now?: number
  onProgress?: (progress: SyncProgress) => void
}

export interface SyncCorpusResult {
  skipped: boolean
  notModified: boolean
  inserted: number
  packageCount: number
  etag: string | null
  lastSyncAt: number
}

export interface ProbePackageOptions extends CacheOptions {
  db?: DatabaseSync
  force?: boolean
  probeTtlMs?: number
  registryUrl?: string
  fetchImpl?: typeof fetch
  now?: number
  maxRetries?: number
  sleepImpl?: (ms: number) => Promise<void>
}

export interface GenerateCandidatesOptions {
  pattern?: string
  prefix?: string
  suffix?: string
  length?: number
  charset?: CandidateCharset
  pronounceable?: boolean
  seed?: number
}

export interface ScanProgress {
  mode: 'check' | 'scan'
  phase: 'screening' | 'probing' | 'preloading' | 'scanning'
  total?: number
  limit?: number
  screened: number
  probed: number
  pendingTotal?: number
  free: number
  current: string | null
}

export interface ScanCandidatesOptions extends CacheOptions, GenerateCandidatesOptions {
  db?: DatabaseSync
  candidates?: string[]
  limit?: number
  concurrency?: number
  ratePerSecond?: number
  includeRisky?: boolean
  force?: boolean
  probeTtlMs?: number
  registryUrl?: string
  fetchImpl?: typeof fetch
  now?: number
  sleepImpl?: (ms: number) => Promise<void>
  onProgress?: (progress: ScanProgress) => void
}

export interface ScannedCandidate {
  candidate: string
  valid: boolean
  normalized: string
  status: ProbeStatus
  risk: SimilarityRisk
  minDistance: number | null
  collisions: string[]
  httpCode: number | null
  conflictHint: string | null
  cached: boolean
}

export type ExecFileFn = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string }
) => Promise<{ stdout: string; stderr: string }>

export type SpawnStdio = ['inherit', 'inherit', 'pipe'] | ['ignore', 'pipe', 'pipe']

export type SpawnFn = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; stdio: SpawnStdio }
) => ChildProcess

export interface ClaimProgress {
  phase: 'checking' | 'publishing' | 'creating_repo'
  name: string
  owner?: string
}

export interface ClaimPackageOptions extends CacheOptions {
  db?: DatabaseSync
  owner?: string
  org?: string
  desc?: string
  description?: string
  visibility?: RepoVisibility
  targetPath?: string
  noRepo?: boolean
  noFs?: boolean
  otp?: string
  quiet?: boolean
  interactive?: boolean
  stderrStream?: SpinnerWriteStream
  workflows?: boolean
  force?: boolean
  dryRun?: boolean
  cwd?: string
  author?: string
  email?: string
  url?: string
  fetchImpl?: typeof fetch
  registryUrl?: string
  probeTtlMs?: number
  execFileImpl?: ExecFileFn
  spawnImpl?: SpawnFn
  now?: number
  onProgress?: (progress: ClaimProgress) => void
}

export interface ClaimPackageResult {
  dryRun: boolean
  name: string
  owner: string | null
  visibility: RepoVisibility
  repo: boolean
  noFs: boolean
  targetDir: string | null
  similarity: SimilarityAssessment
  files: string[]
  steps: string[]
  trustCommand: string | null
}

export interface ParsedE403 {
  isE403: boolean
  conflicts: string[]
  conflictHint: string | null
}

export interface CliDependencies extends CacheOptions {
  db?: DatabaseSync
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  stderrStream?: SpinnerWriteStream
  interactive?: boolean
  ci?: boolean
  fetchImpl?: typeof fetch
  registryUrl?: string
  sourceUrl?: string
  minPackages?: number
  execFileImpl?: ExecFileFn
  spawnImpl?: SpawnFn
  sleepImpl?: (ms: number) => Promise<void>
  cwd?: string
  now?: number
}

export declare const VERSION: string
export declare const DEFAULT_CORPUS_URL: string
export declare const FALLBACK_CORPUS_URL: string
export declare const DEFAULT_MIN_PACKAGES: number
export declare const DEFAULT_REGISTRY_URL: string
export declare const DEFAULT_SYNC_TTL_MS: number
export declare const DEFAULT_PROBE_TTL_MS: number
export declare const DEFAULT_SPINNER_INTERVAL_MS: number
export declare const CLEAR_LINE: string
export declare const SPINNER_FRAMES: string[]
export declare const VALID_PROBE_STATUSES: Set<ProbeStatus>

export declare function truncateStatusText (text: string, columns?: number): string
export declare function createSpinner (options?: SpinnerOptions): Spinner
export declare function formatSyncProgress (progress: SyncProgress): string
export declare function formatScanProgress (progress: ScanProgress): string
export declare function formatClaimProgress (progress: ClaimProgress): string

export declare function resolveCacheDir (options?: CacheOptions): string
export declare function resolveDbPath (options?: CacheOptions): string
export declare function initDatabase (db: DatabaseSync): DatabaseSync
export declare function openCache (options?: CacheOptions): Promise<CacheDatabase>
export declare function isValidUnscopedPackage (name: string): boolean
export declare function toPackageRow (name: string): PackageRow | null
export declare function insertKnownPackages (db: DatabaseSync, names: Iterable<string>): number
export declare function isKnownPackage (db: DatabaseSync, name: string): boolean
export declare function countKnownPackages (db: DatabaseSync): number
export declare function getMeta (db: DatabaseSync, key: string): string | null
export declare function setMeta (db: DatabaseSync, key: string, value: string | number): void
export declare function getProbe (
  db: DatabaseSync,
  name: string,
  options?: { ttlMs?: number; now?: number }
): ProbeRecord | null
export declare function setProbe (
  db: DatabaseSync,
  record: {
    name: string
    status: ProbeStatus
    httpCode?: number | null
    conflictHint?: string | null
    checkedAt?: number
  }
): void

export declare function extractTarEntryStream (
  byteStream: ReadableStream<Uint8Array>,
  isMatch?: (entryPath: string) => boolean
): ReadableStream<Uint8Array>
export declare function streamPackageNames (
  readableStream: ReadableStream<Uint8Array>
): AsyncGenerator<string, void, unknown>
export declare function syncCorpus (options?: SyncCorpusOptions): Promise<SyncCorpusResult>
export declare function probePackage (name: string, options?: ProbePackageOptions): Promise<ProbeResult>

export declare function isBuiltinName (name: string): boolean
export declare function computeStems (lower: string, normalized: string): string[]
export declare function normalizeMoniker (name: string): NormalizedMoniker
export declare function charsLookalike (a: string, b: string): boolean
export declare function damerauLevenshtein (
  a: string,
  b: string,
  options?: { homoglyphs?: boolean }
): number
export declare function createSimilarityIndex (
  db: DatabaseSync | { db: DatabaseSync },
  options?: { preloadLengths?: number[] }
): SimilarityIndex
export declare function assessSimilarity (
  candidate: string,
  db: DatabaseSync | { db: DatabaseSync }
): SimilarityAssessment

export declare class TokenBucket {
  constructor (options?: {
    ratePerSecond?: number
    capacity?: number
    nowFn?: () => number
    sleepFn?: (ms: number) => Promise<void>
  })
  acquire (): Promise<void>
}

export declare function generateCandidates (
  options?: GenerateCandidatesOptions
): Generator<string, void, unknown>
export declare function scanCandidates (options?: ScanCandidatesOptions): Promise<ScannedCandidate[]>

export declare const execCommand: ExecFileFn
export declare function isInteractiveTerminal (
  stdin?: { isTTY?: boolean },
  stdout?: { isTTY?: boolean }
): boolean
export declare function runNpmPublish (options: {
  args: string[]
  cwd?: string
  interactive?: boolean
  quiet?: boolean
  stderrStream?: SpinnerWriteStream
  spawnImpl?: SpawnFn
}): Promise<{ stdout: string; stderr: string; code: number }>
export declare function isEotpError (errorOutput: string): boolean
export declare function parseE403Conflicts (errorOutput: string): ParsedE403
export declare function formatAuthorField (options?: {
  author?: string
  email?: string
  url?: string
}): string
export declare function formatLicenseHolder (options?: {
  author?: string
  email?: string
  owner?: string
  name?: string
}): string
export declare function buildScaffoldFiles (options: {
  name: string
  owner?: string
  description: string
  author?: string
  email?: string
  url?: string
  workflows: boolean
  year: number
  repo?: boolean
}): Record<string, string>
export declare function claimPackage (
  name: string,
  options?: ClaimPackageOptions
): Promise<ClaimPackageResult>

export declare function runCli (argv?: string[], deps?: CliDependencies): Promise<number>

declare const e403: {
  VERSION: string
  openCache: typeof openCache
  syncCorpus: typeof syncCorpus
  probePackage: typeof probePackage
  normalizeMoniker: typeof normalizeMoniker
  assessSimilarity: typeof assessSimilarity
  createSimilarityIndex: typeof createSimilarityIndex
  createSpinner: typeof createSpinner
  damerauLevenshtein: typeof damerauLevenshtein
  generateCandidates: typeof generateCandidates
  scanCandidates: typeof scanCandidates
  claimPackage: typeof claimPackage
  isEotpError: typeof isEotpError
  parseE403Conflicts: typeof parseE403Conflicts
  runNpmPublish: typeof runNpmPublish
  runCli: typeof runCli
}

export default e403
