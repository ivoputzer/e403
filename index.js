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
  buildScaffoldFiles,
  claimPackage,
  execCommand,
  formatAuthorField,
  formatLicenseHolder,
  isEotpError,
  isInteractiveTerminal,
  parseE403Conflicts,
  runNpmPublish
} from './lib/claim.js'
import {
  VERSION,
  formatClaimProgress,
  formatScanProgress,
  formatSyncProgress,
  runCli
} from './lib/cli.js'
import { TokenBucket, generateCandidates, scanCandidates } from './lib/scan.js'
import {
  assessSimilarity,
  charsLookalike,
  computeStems,
  createSimilarityIndex,
  damerauLevenshtein,
  isBuiltinName,
  normalizeMoniker
} from './lib/similarity.js'
import {
  CLEAR_LINE,
  DEFAULT_SPINNER_INTERVAL_MS,
  SPINNER_FRAMES,
  createSpinner,
  truncateStatusText
} from './lib/spinner.js'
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
  CLEAR_LINE,
  DEFAULT_CORPUS_URL,
  DEFAULT_MIN_PACKAGES,
  DEFAULT_PROBE_TTL_MS,
  DEFAULT_REGISTRY_URL,
  DEFAULT_SPINNER_INTERVAL_MS,
  DEFAULT_SYNC_TTL_MS,
  FALLBACK_CORPUS_URL,
  SPINNER_FRAMES,
  TokenBucket,
  VALID_PROBE_STATUSES,
  VERSION,
  assessSimilarity,
  buildScaffoldFiles,
  charsLookalike,
  claimPackage,
  computeStems,
  countKnownPackages,
  createSimilarityIndex,
  createSpinner,
  damerauLevenshtein,
  execCommand,
  extractTarEntryStream,
  formatAuthorField,
  formatClaimProgress,
  formatLicenseHolder,
  formatScanProgress,
  formatSyncProgress,
  generateCandidates,
  getMeta,
  getProbe,
  initDatabase,
  insertKnownPackages,
  isBuiltinName,
  isEotpError,
  isInteractiveTerminal,
  isKnownPackage,
  isValidUnscopedPackage,
  normalizeMoniker,
  openCache,
  parseE403Conflicts,
  probePackage,
  resolveCacheDir,
  resolveDbPath,
  runCli,
  runNpmPublish,
  scanCandidates,
  setMeta,
  setProbe,
  streamPackageNames,
  syncCorpus,
  toPackageRow,
  truncateStatusText
}

export default {
  VERSION,
  openCache,
  syncCorpus,
  probePackage,
  normalizeMoniker,
  assessSimilarity,
  createSimilarityIndex,
  createSpinner,
  damerauLevenshtein,
  generateCandidates,
  scanCandidates,
  claimPackage,
  isEotpError,
  parseE403Conflicts,
  runNpmPublish,
  runCli
}
