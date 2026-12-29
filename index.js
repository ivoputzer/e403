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
  DEFAULT_REGISTRY_URL,
  probePackage,
  streamPackageNames,
  syncCorpus
} from './lib/sync.js'

export {
  DEFAULT_AUTHOR,
  DEFAULT_CORPUS_URL,
  DEFAULT_PROBE_TTL_MS,
  DEFAULT_REGISTRY_URL,
  DEFAULT_SYNC_TTL_MS,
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
  generateCandidates,
  getMeta,
  getProbe,
  initDatabase,
  insertKnownPackages,
  isBuiltinName,
  isKnownPackage,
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
  execCommand,
  generateCandidates,
  scanCandidates,
  claimPackage,
  parseE403Conflicts,
  runCli
}
