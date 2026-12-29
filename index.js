import {
  DEFAULT_PROBE_TTL_MS,
  DEFAULT_SYNC_TTL_MS,
  VALID_PROBE_STATUSES,
  countKnownPackages,
  getMeta,
  getProbe,
  initDatabase,
  insertKnownPackages,
  isKnownPackage,
  isValidUnscopedPackage,
  openCache,
  resolveCacheDir,
  resolveDbPath,
  setMeta,
  setProbe,
  toPackageRow
} from './lib/cache.js'
import {
  DEFAULT_AUTHOR,
  buildScaffoldFiles,
  claimPackage,
  execCommand,
  parseE403Conflicts
} from './lib/claim.js'
import { VERSION, runCli } from './lib/cli.js'
import { TokenBucket, generateCandidates, scanCandidates } from './lib/scan.js'
import {
  assessSimilarity,
  charsLookalike,
  computeStems,
  damerauLevenshtein,
  isBuiltinName,
  normalizeMoniker
} from './lib/similarity.js'
import {
  DEFAULT_CORPUS_URL,
  DEFAULT_MIN_PACKAGES,
  DEFAULT_REGISTRY_URL,
  FALLBACK_CORPUS_URL,
  extractTarEntryStream,
  probePackage,
  streamPackageNames,
  syncCorpus
} from './lib/sync.js'

export {
  DEFAULT_AUTHOR,
  DEFAULT_CORPUS_URL,
  DEFAULT_MIN_PACKAGES,
  DEFAULT_PROBE_TTL_MS,
  DEFAULT_REGISTRY_URL,
  DEFAULT_SYNC_TTL_MS,
  FALLBACK_CORPUS_URL,
  TokenBucket,
  VALID_PROBE_STATUSES,
  VERSION,
  assessSimilarity,
  buildScaffoldFiles,
  charsLookalike,
  claimPackage,
  computeStems,
  countKnownPackages,
  damerauLevenshtein,
  execCommand,
  extractTarEntryStream,
  generateCandidates,
  getMeta,
  getProbe,
  initDatabase,
  insertKnownPackages,
  isBuiltinName,
  isKnownPackage,
  isValidUnscopedPackage,
  normalizeMoniker,
  openCache,
  parseE403Conflicts,
  probePackage,
  resolveCacheDir,
  resolveDbPath,
  runCli,
  scanCandidates,
  setMeta,
  setProbe,
  streamPackageNames,
  syncCorpus,
  toPackageRow
}

export default {
  VERSION,
  openCache,
  syncCorpus,
  probePackage,
  normalizeMoniker,
  assessSimilarity,
  damerauLevenshtein,
  generateCandidates,
  scanCandidates,
  claimPackage,
  parseE403Conflicts,
  runCli
}
