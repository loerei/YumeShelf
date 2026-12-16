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
  type InMemoryAddonFileSystemOptions,
  type NodeAddonFileSystemOptions,
  type NodeFsOps,
} from './fs-adapter.js';

export {
  validateExternalExecutablePath,
} from './external-executable.js';

export {
  normalizeGameDirPath,
  resolveDefaultAddonDataDir,
} from './path-utils.js';

export {
  compareSemver,
  isBlockedCredentialEnvVar,
  isValidSemver,
  parseAddonManifest,
  parseSemver,
  resolveCredentialEnvVarName,
  type ParseAddonManifestOptions,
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
  AddonRegistryClient,
  DEFAULT_ADDON_REGISTRY_URL,
  DEFAULT_MAX_REGISTRY_RESPONSE_BYTES,
  resolveRegistryUrlFromEnv,
  type RegistryCacheEnvelope,
  type RegistryClientOptions,
} from './registry.js';

export {
  AddonDocFetcher,
  MAX_ADDON_DOC_BYTES,
  type AddonDocFetcherOptions,
  type AddonDocType,
} from './doc-fetcher.js';

export {
  AddonCatalogCoordinator,
  MAX_AUTO_UPDATE_CONCURRENCY,
  MIGRATED_AUTO_INSTALL_ALLOWLIST,
  type AddonCatalogCoordinatorOptions,
  type AddonInstallProgressEvent,
  type GameAddonCompatibilityEntry,
  type IAddonCredentialClearPort,
  type IAddonGameLibraryPort,
  type IAddonTaskControlPort,
  type ListCatalogResult,
  type SyncCatalogResult,
} from './catalog-coordinator.js';

export {
  AddonSessionCoordinator,
  MAX_RECOVERY_CONCURRENCY,
  type AddonSessionCoordinatorOptions,
  type EnqueueAddonTaskParams,
  type GameLaunchAddonResult,
  type GameLaunchContext,
  type GameSessionTerminatedContext,
  type GameVariantProfile,
  type IAddonCredentialReadPort,
  type IAddonSessionGamePort,
  type SessionGameRecordView,
} from './session-coordinator.js';

export {
  InstalledAddonStore,
  type InstalledAddonStoreOptions,
  type InstalledAddonsEnvelope,
} from './installed-store.js';

export {
  ADDON_REGISTRY_REPO_BASE_URL,
  MAX_SENT_REQUEST_DESCRIPTION_LENGTH,
  MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH,
  MAX_SENT_REQUEST_TOOL_NAME_LENGTH,
  MAX_SENT_REQUEST_URL_LENGTH,
  SENT_REQUESTS_SCHEMA_VERSION,
  SentRequestsStore,
  buildGitHubDraftIssueUrl,
  buildGitHubSearchIssueUrl,
  validateHttpOrHttpsUrl,
  type CreateSentRequestInput,
  type CreateSentRequestResult,
  type SentRequestRecord,
  type SentRequestToggleAnswer,
  type SentRequestsEnvelope,
  type SentRequestsStoreOptions,
} from './sent-requests-store.js';

export {
  DEFAULT_DISK_SPACE_HEADROOM_BYTES,
  DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_COMPRESSION_RATIO,
  DEFAULT_MAX_ENTRY_BUFFER_BYTES,
  DEFAULT_MAX_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_ZIP_ENTRIES,
  MAX_CENTRAL_DIRECTORY_BYTES,
  ZipExtractor,
  type ZipExtractorOptions,
} from './zip-extractor.js';

export {
  AddonInstaller,
  LocalArchiveImporter,
  resolveAddonVariant,
  resolveContainedAddonDataPath,
  type InstallAddonParams,
  type InstallerOptions,
  type LocalImportOptions,
  type UninstallAddonOptions,
} from './installer.js';

export {
  AddonLifecycleEngine,
  BACKUP_FILE_SUFFIX,
  MAX_SHIM_TEMPLATE_BYTES,
  SESSION_FILE_NAME,
  isStrictlyContained,
  type AddonLifecycleEngineOptions,
  type CompanionLaunchSpec,
  type EnabledAddonInput,
  type PreparedLaunchPlan,
} from './lifecycle-engine.js';

export {
  CompanionSupervisor,
  DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  type CompanionLaunchRequest,
  type CompanionSpawnFn,
  type CompanionSpawnOptions,
  type CompanionSupervisorOptions,
  type KillTreeFn,
} from './companion-supervisor.js';

export {
  DEFAULT_MAX_LINE_BUFFER_BYTES,
  LineBufferedProgressParser,
  MAX_TASK_STEP_CHARS,
  createSecretRedactor,
  interpolateTaskArgs,
  redactSecretValues,
  truncateTaskStep,
  validateTaskActionInputs,
  type LineBufferedProgressParserOptions,
  type TaskActionInputValue,
  type TaskInterpolationBuiltIns,
  type TaskInterpolationContext,
  type TaskProgressUpdate,
} from './task-parser.js';

export {
  DEFAULT_MAX_QUEUE_LENGTH,
  DEFAULT_MAX_RECENT_HISTORY,
  MAX_STDERR_TAIL_BYTES,
  MAX_TASK_ERROR_CHARS,
  TASK_PROGRESS_THROTTLE_MS,
  TaskRunnerService,
  createDefaultKillTreeFn,
  type DefaultKillTreeOptions,
  type ProcessKillFn,
  type TaskEnqueueRequest,
  type TaskResolvedEnv,
  type TaskRunnerServiceOptions,
  type TaskSpawnFn,
  type TaskSpawnOptions,
} from './task-runner.js';

export {
  DEFAULT_AUTO_UPDATE_CONCURRENCY,
  executePlannedAddonUpdates,
  planAddonUpdates,
  type AddonUpdateCandidate,
  type AddonUpdatePlan,
  type ExecuteAddonUpdatesOptions,
  type PlanAddonUpdatesOptions,
} from './update-planner.js';

export {
  NOOP_LOGGER,
  safeLog,
  type AddonActionInputField,
  type AddonActionProgressFormat,
  type AddonActionSpec,
  type AddonCatalogUpdateSummary,
  type AddonCategory,
  type AddonConfigField,
  type AddonCredentialField,
  type AddonLogger,
  type AddonManifest,
  type AddonManifestBase,
  type AddonStrategy,
  type AddonTaskBase,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type AddonTaskRuntime,
  type AddonVariantAsset,
  type CompanionVariantAsset,
  type CompositeVariantAsset,
  type EngineCompatibilityRule,
  type EngineCompatibilityRules,
  type ExternalExecutableSpec,
  type F95EngineTag,
  type GameAddonConfig,
  type InstalledAddonRecord,
  type ShimTemplateSpec,
  type ShimVariantAsset,
  type TaskAddonManifest,
  type TaskVariantAsset,
} from './types.js';
