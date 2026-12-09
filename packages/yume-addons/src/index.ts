/**
 * @yumeshelf/addons — Headless Add-on Core & Runtime Engine
 */

export {
  AddonError,
  ShimFileCollisionError,
  isAddonError,
  type AddonErrorCode,
} from './errors.js';

export {
  InMemoryAddonFileSystem,
  NodeAddonFileSystem,
  type AddonFileStat,
  type IAddonFileSystem,
  type NodeAddonFileSystemOptions,
  type NodeFsOps,
} from './fs-adapter.js';

export {
  compareSemver,
  isValidSemver,
  parseAddonManifest,
  parseSemver,
  type ParsedSemver,
} from './manifest-parser.js';

export {
  DEFAULT_FETCH_TIMEOUT_MS,
  SSRFValidator,
  isBlockedIp,
  safeFetch,
  type DnsResolver,
  type SSRFValidatorOptions,
  type SafeFetchOptions,
} from './ssrf-validator.js';

export {
  NOOP_LOGGER,
  safeLog,
  type AddonCategory,
  type AddonConfigField,
  type AddonLogger,
  type AddonManifest,
  type AddonManifestBase,
  type AddonStrategy,
  type AddonVariantAsset,
  type CompanionVariantAsset,
  type CompositeVariantAsset,
  type EngineCompatibilityRule,
  type EngineCompatibilityRules,
  type F95EngineTag,
  type GameAddonConfig,
  type InstalledAddonRecord,
  type ShimVariantAsset,
} from './types.js';
