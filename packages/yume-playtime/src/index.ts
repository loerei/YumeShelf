/**
 * @yumeshelf/playtime — Headless Playtime Supervision & Session Journal Engine
 */

export {
  SESSION_SCHEMA_VERSION,
  SESSION_READ_RETRY_DELAY_MS,
  SESSION_READ_RETRY_COUNT,
  STALE_LAUNCHING_THRESHOLD_MS,
  STALE_RUNNING_HEARTBEAT_THRESHOLD_MS,
  resolveSafeSessionId,
  normalizeSessionJournal,
  isActiveJournal,
  isTransientSessionReadError,
  delay,
  readSessionJournal,
  writeSessionJournal,
  removeSessionJournal,
  aggregateActiveGameState
} from './journal.js';

export {
  getHelperExeName,
  getNativeHelperProjectDir,
  getNativeHelperReleasePath,
  getPackagedHelperRelativePath,
  resolvePackagedHelperPath,
  resolvePlaytimeHelperPath,
  assertPlaytimeHelperExists
} from './helper-paths.js';

export {
  isPidAlive,
  spawnPlaytimeHelper
} from './helper-process.js';

export {
  createHeadlessPlaytimeSessionManager
} from './session-manager.js';

export type {
  SessionJournal,
  ActiveGameState,
  PlaytimeErrorLogMeta,
  PlaytimeLogger,
  PlaytimeLaunchParameters,
  SessionBeforeLaunchResult,
  SessionLaunchHookContext,
  SessionLifecycleHook,
  FinalizeSessionResult,
  ResolvePlaytimeHelperOptions,
  SpawnPlaytimeHelperOptions,
  HeadlessPlaytimeSessionManagerOptions,
  HeadlessPlaytimeRuntimeSnapshot,
  HeadlessPlaytimeSessionManager
} from './types.js';
