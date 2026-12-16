import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import {
  AddonError,
  AddonInstaller,
  AddonLifecycleEngine,
  AddonRegistryClient,
  CompanionSupervisor,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES,
  InstalledAddonStore,
  LocalArchiveImporter,
  NodeAddonFileSystem,
  SSRFValidator,
  TaskRunnerService,
  ZipExtractor,
  compareSemver,
  executePlannedAddonUpdates,
  interpolateTaskArgs,
  isAddonError,
  isStrictlyContained,
  parseAddonManifest,
  resolveContainedAddonDataPath,
  resolveRegistryUrlFromEnv,
  safeFetch,
  validateExternalExecutablePath,
  validateTaskActionInputs,
  type AddonCatalogUpdateSummary,
  type AddonCredentialField,
  type AddonLogger,
  type AddonManifest,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type EnabledAddonInput,
  type GameAddonConfig,
  type IAddonFileSystem,
  type InstalledAddonRecord,
  type RegistryCacheEnvelope,
} from '@yumeshelf/addons';
import {
  YumeEngine,
  evaluateEngineCompatibility,
  mapStoredEngineToCompatibilityInput,
  type EngineCompatibilityResult,
  type GameEngineProfile,
} from '@yumeshelf/engine';
import { buildLogicalGameId } from '../library-state/continuity';
import type { StoredGameRecord } from '../library-state/migrations';
import { isSafeRecordKey } from '../library-state/scanner';
import type {
  PlaytimeSessionManager,
  SessionBeforeLaunchResult,
  SessionLaunchHookContext,
} from '../playtime-session-manager';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import {
  AddonCredentialVault,
  type AddonCredentialStatus,
} from './addon-credential-vault';
import {
  SentRequestsStore,
  type CreateSentRequestInput,
  type CreateSentRequestResult,
  type SentRequestRecord,
} from './sent-requests-store';

export const MAX_RECOVERY_CONCURRENCY = 16;
export const MAX_AUTO_UPDATE_CONCURRENCY = 3;
export const MAX_ADDON_DOC_BYTES = 1_048_576;

const RESERVED_COMPANION_HOST_ENV_KEYS = new Set([
  'YUMESHELF_GAME_EXE',
  'YUMESHELF_GAME_DIR',
  'YUMESHELF_GAME_KEY',
  'YUMESHELF_HOST_PID',
  'YUMESHELF_ADDON_DATA_DIR',
  'YUMESHELF_EXTERNAL_EXE',
]);

const SENSITIVE_LOG_KEYS = new Set([
  'apikey',
  'key',
  'secret',
  'token',
  'password',
  'usedpassword',
  'es3password',
  'authorization',
  'cookie',
  'credential',
]);

export type AddonDocType = 'readme' | 'changelog' | 'license';

const DOC_TYPE_CONFIG: Record<
  AddonDocType,
  { readonly filenames: readonly string[]; readonly remoteKey: 'readmeUrl' | 'changelogUrl' | 'licenseUrl' }
> = {
  readme: { filenames: ['README.md'], remoteKey: 'readmeUrl' },
  changelog: { filenames: ['CHANGELOG.md'], remoteKey: 'changelogUrl' },
  license: { filenames: ['LICENSE', 'LICENSE.md', 'LICENSE.txt'], remoteKey: 'licenseUrl' },
};

export interface SyncCatalogResult {
  readonly addons: readonly AddonManifest[];
  readonly lastSyncedAt: string;
  readonly offline: boolean;
  readonly updateSummary?: AddonCatalogUpdateSummary;
}

export interface ListCatalogResult extends SyncCatalogResult {
  readonly compatibility?: Readonly<Record<string, EngineCompatibilityResult>>;
}

export interface GameAddonCompatibilityEntry {
  readonly record: InstalledAddonRecord;
  readonly compatibility: EngineCompatibilityResult;
}

export type AddonInstallProgressEvent =
  | {
      readonly addonId: string;
      readonly version: string;
      readonly status: 'downloading';
      readonly downloadedBytes: number;
      readonly totalBytes: number | null;
      readonly percent: number | null;
    }
  | {
      readonly addonId: string;
      readonly version: string;
      readonly status: 'installing' | 'completed';
    }
  | {
      readonly addonId: string;
      readonly version: string;
      readonly status: 'error';
      readonly message: string;
    };

export interface EnqueueAddonTaskParams {
  readonly gameKey: string;
  readonly addonId: string;
  readonly actionId: string;
  readonly inputs?: Readonly<Record<string, unknown>>;
}

export interface GameVariantProfile {
  readonly engineVariant?: string;
  readonly gameArch?: 'x64' | 'arm64' | 'x86';
}

export const MIGRATED_AUTO_INSTALL_ALLOWLIST = new Set<string>([
  'background-chromium',
  'xunity-autotranslator',
]);

export interface AddonHostServiceOptions {
  readonly addonsDir: string;
  readonly addonDataDir?: string;
  readonly appVersion: string;
  readonly libraryState: Pick<
    ReturnType<typeof import('../library-state/index').createLibraryState>,
    'loadDB' | 'getGameRecord' | 'pruneAddonFromAllGames' | 'setGameAddonConfig' | 'removeGameAddonConfig'
  > &
    Partial<
      Pick<
        ReturnType<typeof import('../library-state/index').createLibraryState>,
        'getPendingMigratedAddons' | 'clearPendingMigratedAddon'
      >
    >;
  readonly playtimeSessionManager: Pick<PlaytimeSessionManager, 'registerSessionLifecycleHook' | 'isGameActive'>;
  readonly sentRequestsStore?: SentRequestsStore;
  readonly logger?: AddonLogger;
  readonly fs?: IAddonFileSystem;
  readonly fetchFn?: typeof fetch;
  readonly ssrfValidator?: SSRFValidator;
  readonly nowFn?: () => number;
  readonly registryClient?: AddonRegistryClient;
  readonly installedStore?: InstalledAddonStore;
  readonly installer?: AddonInstaller;
  readonly localArchiveImporter?: LocalArchiveImporter;
  readonly localArchiveMaxUncompressedBytes?: number;
  readonly lifecycleEngine?: AddonLifecycleEngine;
  readonly companionSupervisor?: CompanionSupervisor;
  readonly taskRunner?: TaskRunnerService;
  readonly credentialVault?: AddonCredentialVault;
  readonly docFetchTimeoutMs?: number;
  readonly targetPlatform?: NodeJS.Platform;
  readonly targetArch?: 'x64' | 'arm64' | 'x86';
  readonly inspectExecutable?: (
    exePath: string
  ) => Promise<Pick<GameEngineProfile, 'variant' | 'arch'>>;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function createAbortError(message = 'AddonHostService operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isSensitiveLogKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_LOG_KEYS.has(lower)) {
    return true;
  }
  const compact = lower.replace(/[_-]/g, '');
  return SENSITIVE_LOG_KEYS.has(compact);
}

export function sanitizeLoggerContext(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return sanitizeUserPaths(value);
  }
  if (value instanceof Error) {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    return {
      name: value.name,
      message: sanitizeUserPaths(value.message),
      stack: value.stack ? sanitizeUserPaths(value.stack) : undefined,
      causeChain: extractSanitizedCauseChain(value),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    return value.map((item) => sanitizeLoggerContext(item, seen));
  }
  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveLogKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLoggerContext(v, seen);
      }
    }
    return out;
  }
  return value;
}

export function createSanitizedAddonLogger(sink?: AddonLogger): Required<AddonLogger> {
  const target = (sink ?? console) as unknown as Record<string, unknown>;

  const emit = (
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    meta?: Readonly<Record<string, unknown>>
  ): void => {
    const fn = target[level];
    if (typeof fn !== 'function') {
      return;
    }
    const safeMsg = sanitizeUserPaths(message);
    if (meta !== undefined) {
      (fn as (msg: string, ctx: unknown) => void).call(target, safeMsg, sanitizeLoggerContext(meta));
    } else {
      (fn as (msg: string) => void).call(target, safeMsg);
    }
  };

  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  };
}

export function normalizeGameDirPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return path.win32.resolve(trimmed);
  }
  if (trimmed.startsWith('/')) {
    return path.posix.resolve(trimmed);
  }
  return path.resolve(trimmed);
}

function dirnameCrossPlatform(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (/^[a-zA-Z]:(\/.*)?$/.test(norm) || /^\/\/[^/]+\/[^/]+/.test(norm)) {
    const dir = path.win32.dirname(norm).replace(/\\/g, '/');
    return dir.length > 3 && dir.endsWith('/') ? dir.slice(0, -1) : dir;
  }
  const dir = path.posix.dirname(norm);
  return dir.length > 1 && dir.endsWith('/') ? dir.slice(0, -1) : dir;
}

function resolveDefaultAddonDataDir(normAddonsDir: string): string {
  const parent = dirnameCrossPlatform(normAddonsDir);
  return parent.endsWith('/') ? `${parent}addon-data` : `${parent}/addon-data`;
}

function assertValidAddonId(addonId: unknown): asserts addonId is string {
  if (
    typeof addonId !== 'string' ||
    addonId.trim().length === 0 ||
    !isSafeRecordKey(addonId) ||
    !isSafeRecordKey(addonId.trim())
  ) {
    throw new Error(`Invalid addonId: ${sanitizeUserPaths(addonId)}`);
  }
}

function assertValidGameKey(gameKey: unknown): asserts gameKey is string {
  if (
    typeof gameKey !== 'string' ||
    gameKey.trim().length === 0 ||
    !isSafeRecordKey(gameKey) ||
    !isSafeRecordKey(gameKey.trim())
  ) {
    throw new Error(`Invalid gameKey: ${sanitizeUserPaths(gameKey)}`);
  }
}

export class AddonHostService {
  private readonly addonsDir: string;
  private readonly addonDataDir: string;
  private readonly appVersion: string;
  private readonly libraryState: AddonHostServiceOptions['libraryState'];
  private readonly playtimeSessionManager: AddonHostServiceOptions['playtimeSessionManager'];
  private readonly fs: IAddonFileSystem;
  private readonly fetchFn: typeof fetch;
  private readonly ssrfValidator: SSRFValidator;
  private readonly nowFn: () => number;
  private readonly logger: Required<AddonLogger>;
  private readonly registryCachePath: string;
  private readonly docFetchTimeoutMs: number;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly targetArch: 'x64' | 'arm64' | 'x86';
  private readonly inspectExecutable: (
    exePath: string
  ) => Promise<Pick<GameEngineProfile, 'variant' | 'arch'>>;

  public readonly sentRequestsStore: SentRequestsStore;
  private readonly registryClient: AddonRegistryClient;
  private readonly installedStore: InstalledAddonStore;
  private readonly installer: AddonInstaller;
  private readonly localZipExtractor: ZipExtractor;
  private readonly localArchiveImporter: LocalArchiveImporter;
  private readonly lifecycleEngine: AddonLifecycleEngine;
  private readonly companionSupervisor: CompanionSupervisor;
  private readonly taskRunner: TaskRunnerService;
  private readonly credentialVault: AddonCredentialVault;

  private readonly addonQueues = new Map<string, Promise<unknown>>();
  private readonly activeSessionGameDirs = new Map<string, string>();
  private readonly launchingGameKeys = new Set<string>();
  private readonly installProgressListeners = new Set<(event: AddonInstallProgressEvent) => void>();
  private readonly downloadContext = new AsyncLocalStorage<{ addonId: string; version: string }>();

  private readonly disposeAbortController = new AbortController();
  private isDisposed = false;
  private disposePromise: Promise<void> | null = null;
  private unsubscribeSessionHook: (() => void) | null = null;
  private inFlightSyncPromise: Promise<SyncCatalogResult> | null = null;
  private lastKnownCatalog: readonly AddonManifest[] | null = null;

  constructor(options: AddonHostServiceOptions) {
    this.addonsDir = options.addonsDir;
    this.appVersion = options.appVersion;
    this.libraryState = options.libraryState;
    this.playtimeSessionManager = options.playtimeSessionManager;
    this.fs = options.fs ?? new NodeAddonFileSystem();
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.ssrfValidator = options.ssrfValidator ?? new SSRFValidator();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.logger = createSanitizedAddonLogger(options.logger);
    this.docFetchTimeoutMs = options.docFetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.targetArch =
      options.targetArch ??
      (process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'x64');
    this.inspectExecutable =
      options.inspectExecutable ?? ((exePath) => YumeEngine.inspectExecutable(exePath));

    const normAddonsDir = this.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
    this.addonDataDir = options.addonDataDir
      ? options.addonDataDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
      : resolveDefaultAddonDataDir(normAddonsDir);
    this.registryCachePath = `${normAddonsDir}/registry-cache.json`;
    const installedStorePath = `${normAddonsDir}/installed.json`;

    this.sentRequestsStore =
      options.sentRequestsStore ??
      new SentRequestsStore({
        filePath: path.join(this.addonsDir, 'sent-requests.json'),
        nowFn: this.nowFn,
      });

    this.registryClient =
      options.registryClient ??
      new AddonRegistryClient(this.fs, {
        registryUrl: resolveRegistryUrlFromEnv(process.env),
        fetchFn: this.fetchFn,
        ssrfValidator: this.ssrfValidator,
        nowFn: this.nowFn,
        logger: this.logger,
      });

    this.installedStore =
      options.installedStore ??
      new InstalledAddonStore(installedStorePath, this.fs, {
        nowFn: this.nowFn,
        logger: this.logger,
      });

    const zipExtractor = new ZipExtractor(this.fs);
    this.localZipExtractor = new ZipExtractor(this.fs, {
      maxUncompressedBytes:
        options.localArchiveMaxUncompressedBytes ?? DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES,
    });
    const progressAwareFetchFn = this.createProgressAwareFetch();

    this.installer =
      options.installer ??
      new AddonInstaller(this.addonsDir, this.fs, zipExtractor, this.installedStore, {
        fetchFn: progressAwareFetchFn,
        ssrfValidator: this.ssrfValidator,
        nowFn: this.nowFn,
        logger: this.logger,
      });

    this.localArchiveImporter =
      options.localArchiveImporter ??
      new LocalArchiveImporter(this.addonsDir, this.fs, this.localZipExtractor, this.installedStore, {
        nowFn: this.nowFn,
        logger: this.logger,
      });

    this.lifecycleEngine =
      options.lifecycleEngine ??
      new AddonLifecycleEngine(this.fs, {
        logger: this.logger,
        targetPlatform: this.targetPlatform,
      });

    this.companionSupervisor =
      options.companionSupervisor ??
      new CompanionSupervisor({
        fs: this.fs,
        logger: this.logger,
      });

    this.taskRunner =
      options.taskRunner ??
      new TaskRunnerService({
        fs: this.fs,
        targetPlatform: this.targetPlatform,
        nowFn: this.nowFn,
        logger: this.logger,
        redactOutput: (line) => sanitizeUserPaths(line),
      });

    this.credentialVault =
      options.credentialVault ??
      new AddonCredentialVault({
        safeStorage: {
          isEncryptionAvailable: () => false,
          encryptString: () => {
            throw new Error('SafeStorage encryption is unavailable');
          },
          decryptString: () => {
            throw new Error('SafeStorage decryption is unavailable');
          },
        },
        credentialsFilePath: `${normAddonsDir}/credentials.enc`,
        nowProvider: this.nowFn,
      });

    if (typeof this.playtimeSessionManager.registerSessionLifecycleHook === 'function') {
      this.unsubscribeSessionHook = this.playtimeSessionManager.registerSessionLifecycleHook({
        onBeforeLaunch: (ctx) => this.handleBeforeLaunch(ctx),
        onSessionTerminated: (ctx) => this.handleSessionTerminated(ctx),
      });
    }
  }

  private resolveTargetOs(): 'win32' | 'linux' | 'darwin' {
    return this.targetPlatform === 'win32' || this.targetPlatform === 'darwin'
      ? this.targetPlatform
      : 'linux';
  }

  private assertNotDisposed(): void {
    if (this.isDisposed || this.disposeAbortController.signal.aborted) {
      throw createAbortError('AddonHostService is disposed');
    }
  }

  private async ensureAddonDataDir(addonId: string): Promise<string> {
    const dataDir = resolveContainedAddonDataPath(this.addonDataDir, addonId);
    await this.fs.mkdir(dataDir, { recursive: true });
    return dataDir;
  }

  public onInstallProgress(listener: (event: AddonInstallProgressEvent) => void): () => void {
    this.installProgressListeners.add(listener);
    return () => {
      this.installProgressListeners.delete(listener);
    };
  }

  private emitInstallProgress(
    event: AddonInstallProgressEvent,
    localCallback?: (event: AddonInstallProgressEvent) => void
  ): void {
    if (localCallback) {
      try {
        localCallback(event);
      } catch {
        // Never allow listener errors to disrupt install flow
      }
    }
    for (const listener of [...this.installProgressListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate progress listener failures
      }
    }
  }

  private createProgressAwareFetch(): typeof fetch {
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const response = await this.fetchFn(input, init);
      const ctx = this.downloadContext.getStore();
      if (!ctx || !response.ok || !response.body) {
        return response;
      }

      const contentLengthHeader = response.headers.get('content-length');
      const parsedTotal = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
      const reader = response.body.getReader();
      let downloadedBytes = 0;

      const wrappedBody = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (value) {
            downloadedBytes += value.byteLength;
            const percent =
              totalBytes !== null
                ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 1000) / 10)
                : null;
            this.emitInstallProgress({
              addonId: ctx.addonId,
              version: ctx.version,
              status: 'downloading',
              downloadedBytes,
              totalBytes,
              percent,
            });
            controller.enqueue(value);
          }
        },
        cancel: async (reason) => {
          await reader.cancel(reason);
        },
      });

      return new Response(wrappedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  }

  private enqueueForAddon<T>(addonId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.addonQueues.get(addonId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => fn());
    const nextTail = run.then(
      () => undefined,
      () => undefined
    );
    this.addonQueues.set(addonId, nextTail);
    void nextTail.finally(() => {
      if (this.addonQueues.get(addonId) === nextTail) {
        this.addonQueues.delete(addonId);
      }
    });
    return run;
  }

  private hasPerGameVariantDiscriminators(
    variants: readonly { readonly engineVariant?: string; readonly arch?: readonly string[] }[] | undefined
  ): boolean {
    if (!variants || variants.length === 0) {
      return false;
    }
    const distinctArches = new Set<string>();
    for (const v of variants) {
      if (v.engineVariant) {
        return true;
      }
      if (v.arch) {
        for (const a of v.arch) {
          distinctArches.add(a);
        }
      }
    }
    return distinctArches.size > 1;
  }

  private selectVariantIndex(
    record: InstalledAddonRecord,
    gameProfile?: GameVariantProfile
  ): number | undefined {
    const manifest = record.manifest;
    if (!manifest?.variants || manifest.variants.length === 0) {
      return undefined;
    }
    const targetOs = this.resolveTargetOs();
    if (gameProfile && this.hasPerGameVariantDiscriminators(manifest.variants)) {
      const effectiveArch = gameProfile.gameArch ?? this.targetArch;
      const perGameIdx = manifest.variants.findIndex((v) => {
        const osOk = !v.os || v.os.includes(targetOs);
        const engineOk = !v.engineVariant || v.engineVariant === gameProfile.engineVariant;
        const archOk = !v.arch || v.arch.includes(effectiveArch);
        return osOk && engineOk && archOk;
      });
      if (perGameIdx !== -1) {
        return perGameIdx;
      }
    }
    if (record.selectedVariant) {
      const idx = manifest.variants.findIndex((v) => v.id === record.selectedVariant);
      if (idx !== -1) {
        return idx;
      }
    }
    const targetArch = this.targetArch;
    const matchIdx = manifest.variants.findIndex((v) => {
      const osOk = !v.os || v.os.includes(targetOs);
      const archOk = !v.arch || v.arch.includes(targetArch);
      return osOk && archOk;
    });
    return matchIdx !== -1 ? matchIdx : 0;
  }

  private async handleBeforeLaunch(
    context: SessionLaunchHookContext
  ): Promise<SessionBeforeLaunchResult | void> {
    if (this.taskRunner.hasBlockingTaskForGame(context.gameKey)) {
      throw new AddonError(
        'GAME_LAUNCH_TASK_CONFLICT',
        `Cannot launch game "${context.gameKey}" while a file-mutating add-on task is active or queued`,
        { gameKey: context.gameKey }
      );
    }

    this.launchingGameKeys.add(context.gameKey);
    try {
      const gameRecord = (await this.libraryState.getGameRecord(context.gameKey)) as StoredGameRecord | null;
      const rawAddons = Array.isArray(gameRecord?.addons) ? gameRecord.addons : [];
      const enabledConfigs = rawAddons.filter(
        (entry) => entry && entry.enabled === true && typeof entry.addonId === 'string'
      );
      if (enabledConfigs.length === 0) {
        return undefined;
      }

      const installedEnvelope = await this.installedStore.load();
      const installedById = new Map(installedEnvelope.addons.map((rec) => [rec.id, rec]));
      const normAddonsDir = this.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');

      let gameProfile: GameVariantProfile | undefined;
      const needsPerGameInspection = enabledConfigs.some((cfg) => {
        const rec = installedById.get(cfg.addonId);
        return this.hasPerGameVariantDiscriminators(rec?.manifest?.variants);
      });
      if (needsPerGameInspection) {
        try {
          const inspected = await this.inspectExecutable(context.exePath);
          gameProfile = {
            engineVariant: inspected.variant,
            gameArch:
              inspected.arch === 'x64' || inspected.arch === 'arm64' || inspected.arch === 'x86'
                ? inspected.arch
                : undefined,
          };
        } catch (inspectErr) {
          this.logger.warn(
            '[ADDONS][LAUNCH] Failed to inspect game executable; falling back to stored engine profile',
            {
              gameKey: sanitizeUserPaths(context.gameKey),
              errorChain: extractSanitizedCauseChain(inspectErr),
            }
          );
          const storedInput = mapStoredEngineToCompatibilityInput(gameRecord?.engine);
          if (typeof storedInput === 'object' && storedInput !== null) {
            const storedArch = storedInput.arch;
            gameProfile = {
              engineVariant: storedInput.variant,
              gameArch:
                storedArch === 'x64' || storedArch === 'arm64' || storedArch === 'x86'
                  ? storedArch
                  : undefined,
            };
          }
        }
      }

      const enabledInputs: EnabledAddonInput[] = [];
      for (const cfg of enabledConfigs) {
        const record = installedById.get(cfg.addonId);
        if (!record || !record.manifest) {
          continue;
        }
        const installDir = record.installDir ?? `${normAddonsDir}/${record.id}`;
        const variantIndex = this.selectVariantIndex(record, gameProfile);
        enabledInputs.push({
          manifest: record.manifest,
          installDir,
          ...(variantIndex !== undefined ? { variantIndex } : {}),
          ...(cfg.settings !== undefined ? { settings: cfg.settings } : {}),
        });
      }

      if (enabledInputs.length === 0) {
        return undefined;
      }

      const rawFolder =
        typeof gameRecord?.folderPath === 'string' && gameRecord.folderPath.trim().length > 0
          ? gameRecord.folderPath.trim()
          : path.dirname(context.exePath);
      const gameDir = normalizeGameDirPath(rawFolder);

      let prepared = false;
      try {
        const plan = await this.lifecycleEngine.prepareLaunch(gameDir, enabledInputs);
        prepared = true;

        for (const comp of plan.companions) {
          const compRecord = installedById.get(comp.addonId);
          const compCredSchema = compRecord?.manifest?.credentialsSchema;
          let companionCredEnv: Record<string, string> = {};
          if (compCredSchema && compCredSchema.length > 0) {
            const resolved = await this.credentialVault.resolveEnvForAddon(
              comp.addonId,
              compCredSchema
            );
            if (resolved.missingRequired.length > 0) {
              this.logger.warn(
                '[ADDONS][COMPANION] Launching companion with missing required credentials',
                {
                  addonId: sanitizeUserPaths(comp.addonId),
                  missingKeys: resolved.missingRequired,
                }
              );
            }
            companionCredEnv = resolved.env;
          }

          const addonDataDir = await this.ensureAddonDataDir(comp.addonId);

          const mergedEnv: NodeJS.ProcessEnv = {
            ...process.env,
            ...context.launchParams.env,
            ...plan.launchEnv,
            ...companionCredEnv,
          };
          for (const key of Object.keys(mergedEnv)) {
            if (RESERVED_COMPANION_HOST_ENV_KEYS.has(key.toUpperCase())) {
              delete mergedEnv[key];
            }
          }
          const companionEnv: NodeJS.ProcessEnv = {
            ...mergedEnv,
            YUMESHELF_GAME_EXE: context.exePath,
            YUMESHELF_GAME_DIR: gameDir,
            YUMESHELF_GAME_KEY: context.gameKey,
            YUMESHELF_HOST_PID: String(process.pid),
            YUMESHELF_ADDON_DATA_DIR: addonDataDir,
            ...(compRecord?.externalExecutablePath !== undefined
              ? { YUMESHELF_EXTERNAL_EXE: compRecord.externalExecutablePath }
              : {}),
          };

          await this.companionSupervisor.launch(context.gameKey, {
            addonId: comp.addonId,
            addonDir: comp.addonDir,
            ...(comp.entryPoint !== undefined ? { entryPoint: comp.entryPoint } : {}),
            ...(compRecord?.externalExecutablePath !== undefined
              ? { externalExecutablePath: compRecord.externalExecutablePath }
              : {}),
            ...(comp.externalExecutableSpec !== undefined
              ? { externalExecutableSpec: comp.externalExecutableSpec }
              : {}),
            args: comp.args,
            ...(comp.entryPoint !== undefined ? { cwd: comp.addonDir } : {}),
            env: companionEnv,
          });
        }

        this.activeSessionGameDirs.set(context.gameKey, gameDir);
        return {
          launchArgs: plan.launchArgs,
          launchEnv: plan.launchEnv,
        };
      } catch (launchErr) {
        try {
          await this.companionSupervisor.stop(context.gameKey);
        } catch (stopErr) {
          this.logger.warn('[ADDONS][LAUNCH_ROLLBACK] Companion stop failed during launch rollback', {
            gameKey: sanitizeUserPaths(context.gameKey),
            gameDir: sanitizeUserPaths(gameDir),
            errorChain: extractSanitizedCauseChain(stopErr),
          });
        }

        if (prepared) {
          try {
            await this.lifecycleEngine.cleanupSession(gameDir);
          } catch (cleanupErr) {
            this.logger.warn('[ADDONS][LAUNCH_ROLLBACK] Session cleanup failed during launch rollback', {
              gameKey: sanitizeUserPaths(context.gameKey),
              gameDir: sanitizeUserPaths(gameDir),
              errorChain: extractSanitizedCauseChain(cleanupErr),
            });
          }
        }

        throw launchErr;
      }
    } finally {
      this.launchingGameKeys.delete(context.gameKey);
    }
  }

  private async handleSessionTerminated(context: {
    readonly gameKey: string;
    readonly sessionId?: string;
  }): Promise<void> {
    let gameDir = this.activeSessionGameDirs.get(context.gameKey);
    this.activeSessionGameDirs.delete(context.gameKey);

    if (!gameDir) {
      try {
        const gameRecord = await this.libraryState.getGameRecord(context.gameKey);
        if (typeof gameRecord?.folderPath === 'string' && gameRecord.folderPath.trim().length > 0) {
          gameDir = normalizeGameDirPath(gameRecord.folderPath.trim());
        }
      } catch (lookupErr) {
        this.logger.warn('[ADDONS][SESSION_TERMINATED] Failed resolving game directory', {
          gameKey: sanitizeUserPaths(context.gameKey),
          errorChain: extractSanitizedCauseChain(lookupErr),
        });
      }
    }

    let teardownError: unknown;

    try {
      await this.companionSupervisor.stop(context.gameKey);
    } catch (stopErr) {
      teardownError ??= stopErr;
      this.logger.warn('[ADDONS][SESSION_TERMINATED] Companion stop failed', {
        gameKey: sanitizeUserPaths(context.gameKey),
        ...(gameDir ? { gameDir: sanitizeUserPaths(gameDir) } : {}),
        errorChain: extractSanitizedCauseChain(stopErr),
      });
    }

    if (gameDir) {
      try {
        await this.lifecycleEngine.cleanupSession(gameDir);
      } catch (cleanupErr) {
        teardownError ??= cleanupErr;
        this.logger.warn('[ADDONS][SESSION_TERMINATED] Session cleanup failed', {
          gameKey: sanitizeUserPaths(context.gameKey),
          gameDir: sanitizeUserPaths(gameDir),
          errorChain: extractSanitizedCauseChain(cleanupErr),
        });
      }
    }

    if (teardownError !== undefined) {
      throw teardownError;
    }
  }

  public async recoverOnStartup(): Promise<void> {
    try {
      const db = await this.libraryState.loadDB();
      const allRecords: unknown[] = [
        ...Object.values(db?.games ?? {}),
        ...Object.values(db?.archivedGames ?? {}),
      ];

      const uniqueDirs = new Set<string>();
      for (const rec of allRecords) {
        const folderPath =
          rec !== null && typeof rec === 'object'
            ? (rec as { folderPath?: unknown }).folderPath
            : undefined;
        if (typeof folderPath === 'string' && folderPath.trim().length > 0) {
          uniqueDirs.add(normalizeGameDirPath(folderPath.trim()));
        }
      }

      const dirs = [...uniqueDirs];
      for (let i = 0; i < dirs.length; i += MAX_RECOVERY_CONCURRENCY) {
        if (this.isDisposed || this.disposeAbortController.signal.aborted) {
          break;
        }
        const batch = dirs.slice(i, i + MAX_RECOVERY_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map((dir) => this.lifecycleEngine.recoverCrashedSessions([dir]))
        );
        for (let j = 0; j < results.length; j++) {
          const result = results[j];
          if (result.status === 'rejected') {
            this.logger.warn('[ADDONS][RECOVERY] Crash recovery failed for game directory', {
              folderPath: sanitizeUserPaths(batch[j]),
              errorChain: extractSanitizedCauseChain(result.reason),
            });
          }
        }
      }
    } catch (err) {
      this.logger.warn('[ADDONS][RECOVERY] Startup crash recovery failed', {
        errorChain: extractSanitizedCauseChain(err),
      });
    }
  }

  public async processPendingMigratedAddons(): Promise<void> {
    if (this.isDisposed || this.disposeAbortController.signal.aborted) {
      return;
    }
    const rawPending = (await this.libraryState.getPendingMigratedAddons?.()) ?? [];
    if (rawPending.length === 0) {
      return;
    }

    const allowlisted = [...new Set(rawPending.filter((id) => MIGRATED_AUTO_INSTALL_ALLOWLIST.has(id)))];
    if (allowlisted.length === 0) {
      return;
    }

    const installedEnvelope = await this.installedStore.load();
    const installedIds = new Set(installedEnvelope.addons.map((rec) => rec.id));
    const allowlistedPending: string[] = [];

    for (const addonId of allowlisted) {
      if (installedIds.has(addonId)) {
        await this.libraryState.clearPendingMigratedAddon?.(addonId);
      } else {
        allowlistedPending.push(addonId);
      }
    }

    if (allowlistedPending.length === 0) {
      return;
    }

    let catalog: SyncCatalogResult;
    try {
      catalog = await this.listCatalog();
    } catch (syncErr) {
      this.logger.warn(
        '[ADDONS][MIGRATION_AUTOINSTALL] Catalog sync failed; keeping migrated add-ons pending for next startup',
        {
          pendingAddonIds: allowlistedPending,
          errorChain: extractSanitizedCauseChain(syncErr),
        }
      );
      return;
    }

    const catalogIds = new Set(catalog.addons.map((a) => a.id));
    for (const addonId of allowlistedPending) {
      if (this.isDisposed || this.disposeAbortController.signal.aborted) {
        break;
      }
      if (!catalogIds.has(addonId)) {
        continue;
      }
      try {
        await this.install(addonId);
        await this.libraryState.clearPendingMigratedAddon?.(addonId);
      } catch (installErr) {
        this.logger.warn(
          '[ADDONS][MIGRATION_AUTOINSTALL] Failed to auto-install migrated add-on; keeping pending for next startup',
          {
            addonId: sanitizeUserPaths(addonId),
            errorChain: extractSanitizedCauseChain(installErr),
          }
        );
      }
    }
  }

  public async dispose(): Promise<void> {
    this.isDisposed = true;
    this.disposeAbortController.abort(createAbortError('AddonHostService disposed'));

    if (this.disposePromise) {
      return this.disposePromise;
    }

    this.disposePromise = (async () => {
      const unsubscribe = this.unsubscribeSessionHook;
      this.unsubscribeSessionHook = null;
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {
          // Ignore unsubscribe errors during shutdown
        }
      }

      try {
        await this.taskRunner.dispose();
      } catch (err) {
        console.error('[ADDONS][DISPOSE] Task runner teardown failed:', {
          errorChain: extractSanitizedCauseChain(err),
        });
      }

      try {
        await this.companionSupervisor.dispose();
      } catch (err) {
        console.error('[ADDONS][DISPOSE] Companion supervisor teardown failed:', {
          errorChain: extractSanitizedCauseChain(err),
        });
      }
    })();

    return this.disposePromise;
  }

  private async isAddonUsedByActiveGame(addonId: string): Promise<boolean> {
    const db = await this.libraryState.loadDB();
    const games = db?.games;
    if (!games || typeof games !== 'object') {
      return false;
    }

    for (const [gameKey, rawRecord] of Object.entries(games)) {
      if (!isSafeRecordKey(gameKey) || !rawRecord || typeof rawRecord !== 'object') {
        continue;
      }
      const record = rawRecord as StoredGameRecord;
      if (!Array.isArray(record.addons)) {
        continue;
      }
      const usesAddon = record.addons.some(
        (entry) => entry && entry.addonId === addonId && entry.enabled === true
      );
      if (!usesAddon) {
        continue;
      }
      const logicalId = buildLogicalGameId({ ...record, gameKey });
      if (
        this.playtimeSessionManager.isGameActive(gameKey) ||
        (Boolean(logicalId) && this.playtimeSessionManager.isGameActive(logicalId))
      ) {
        return true;
      }
    }

    return false;
  }

  private async resolveManifestForInstall(target: string | AddonManifest): Promise<AddonManifest> {
    if (typeof target === 'object' && target !== null) {
      return parseAddonManifest(target);
    }
    assertValidAddonId(target);

    if (this.lastKnownCatalog) {
      const found = this.lastKnownCatalog.find((entry) => entry.id === target);
      if (found) {
        return found;
      }
    }

    const cached = await this.registryClient.loadCache(this.registryCachePath);
    if (cached) {
      this.lastKnownCatalog = cached.addons;
      const found = cached.addons.find((entry) => entry.id === target);
      if (found) {
        return found;
      }
    }

    const fetched = await this.registryClient.fetchRegistry(this.registryCachePath, {
      signal: this.disposeAbortController.signal,
    });
    this.lastKnownCatalog = fetched.addons;
    const found = fetched.addons.find((entry) => entry.id === target);
    if (!found) {
      throw new Error(`Add-on "${target}" was not found in the registry catalog`);
    }
    return found;
  }

  public async install(
    target: string | AddonManifest,
    options?: { readonly onProgress?: (event: AddonInstallProgressEvent) => void }
  ): Promise<InstalledAddonRecord> {
    this.assertNotDisposed();
    const manifest = await this.resolveManifestForInstall(target);
    assertValidAddonId(manifest.id);

    return this.enqueueForAddon(manifest.id, async () => {
      this.assertNotDisposed();

      const existing = (await this.installedStore.load()).addons.find(
        (entry) => entry.id === manifest.id
      );
      if (existing && (await this.isAddonUsedByActiveGame(manifest.id))) {
        throw new Error(
          `Cannot update add-on "${manifest.id}" while an active game session is using it`
        );
      }

      if (existing && this.taskRunner.hasTaskForAddon(manifest.id)) {
        await this.taskRunner.cancelByAddon(manifest.id);
      }

      this.emitInstallProgress(
        {
          addonId: manifest.id,
          version: manifest.version,
          status: 'downloading',
          downloadedBytes: 0,
          totalBytes: null,
          percent: 0,
        },
        options?.onProgress
      );

      try {
        const updatedRecord = await this.downloadContext.run(
          { addonId: manifest.id, version: manifest.version },
          () =>
            this.installer.install(manifest, {
              currentAppVersion: this.appVersion,
              targetOs: this.resolveTargetOs(),
              targetArch: this.targetArch,
              signal: this.disposeAbortController.signal,
            })
        );

        let finalRecord = updatedRecord;
        if (existing) {
          finalRecord = {
            ...updatedRecord,
            pinned: existing.pinned,
            autoUpdate: existing.autoUpdate,
            installedAt: existing.installedAt,
            ...(existing.externalExecutablePath !== undefined
              ? { externalExecutablePath: existing.externalExecutablePath }
              : {}),
          };
          await this.installedStore.upsert(finalRecord);
        }

        this.emitInstallProgress(
          {
            addonId: manifest.id,
            version: manifest.version,
            status: 'completed',
          },
          options?.onProgress
        );

        return finalRecord;
      } catch (err) {
        const safeMessage = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
        this.emitInstallProgress(
          {
            addonId: manifest.id,
            version: manifest.version,
            status: 'error',
            message: safeMessage,
          },
          options?.onProgress
        );
        throw err;
      }
    });
  }

  public async importLocalArchive(archivePath: string): Promise<InstalledAddonRecord> {
    this.assertNotDisposed();
    if (typeof archivePath !== 'string' || archivePath.trim().length === 0) {
      throw new Error('Invalid archivePath');
    }

    const manifestBuf = await this.localZipExtractor.readEntryBuffer(archivePath, 'manifest.json', {
      maxBytes: MAX_ADDON_DOC_BYTES,
      signal: this.disposeAbortController.signal,
    });
    if (manifestBuf === null) {
      throw new AddonError('MANIFEST_INVALID', 'Archive does not contain a root manifest.json', {
        operation: 'importLocalArchive.readManifest',
      });
    }
    const text = manifestBuf.toString('utf8');

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch (parseErr) {
      throw new AddonError(
        'MANIFEST_INVALID',
        'Archive manifest.json is not valid JSON',
        { operation: 'importLocalArchive.parseManifest' },
        { cause: parseErr }
      );
    }

    const manifest = parseAddonManifest(parsedJson, { source: 'local' });

    assertValidAddonId(manifest.id);

    return this.enqueueForAddon(manifest.id, async () => {
      this.assertNotDisposed();

      if (await this.isAddonUsedByActiveGame(manifest.id)) {
        throw new Error(
          `Cannot import add-on "${manifest.id}" while an active game session is using it`
        );
      }

      if (this.taskRunner.hasTaskForAddon(manifest.id)) {
        await this.taskRunner.cancelByAddon(manifest.id);
      }

      const existing = (await this.installedStore.load()).addons.find(
        (entry) => entry.id === manifest.id
      );

      const updatedRecord = await this.localArchiveImporter.importArchive(archivePath, manifest, {
        currentAppVersion: this.appVersion,
        signal: this.disposeAbortController.signal,
      });

      if (existing) {
        const preserved: InstalledAddonRecord = {
          ...updatedRecord,
          pinned: existing.pinned,
          autoUpdate: existing.autoUpdate,
          installedAt: existing.installedAt,
          ...(existing.externalExecutablePath !== undefined
            ? { externalExecutablePath: existing.externalExecutablePath }
            : {}),
        };
        await this.installedStore.upsert(preserved);
        return preserved;
      }

      return updatedRecord;
    });
  }

  public async hasAddonData(addonId: string): Promise<boolean> {
    assertValidAddonId(addonId);
    const dataDir = resolveContainedAddonDataPath(this.addonDataDir, addonId);
    try {
      const entries = await this.fs.readdir(dataDir);
      return entries.length > 0;
    } catch (err) {
      const code = getErrCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      throw err;
    }
  }

  public async uninstall(
    addonId: string,
    options?: { readonly removeData?: boolean }
  ): Promise<void> {
    assertValidAddonId(addonId);
    const removeData = options?.removeData === true;

    return this.enqueueForAddon(addonId, async () => {
      if (await this.isAddonUsedByActiveGame(addonId)) {
        throw new Error(
          `Cannot uninstall add-on "${addonId}" while an active game session is using it`
        );
      }
      await this.taskRunner.cancelByAddon(addonId);
      await this.installer.uninstall(
        addonId,
        removeData ? { removeData: true, addonDataDir: this.addonDataDir } : undefined
      );
      await this.libraryState.pruneAddonFromAllGames(addonId);
      try {
        await this.credentialVault.clearAddonCredentials(addonId);
      } catch (credErr) {
        if (credErr instanceof Error && credErr.message === 'FUTURE_SCHEMA_VERSION') {
          this.logger.warn('[ADDONS][UNINSTALL] Skipping credential clear in future-schema mode', {
            addonId: sanitizeUserPaths(addonId),
          });
        } else {
          throw credErr;
        }
      }
    });
  }

  public async setPinned(addonId: string, pinned: boolean): Promise<InstalledAddonRecord[]> {
    assertValidAddonId(addonId);
    if (typeof pinned !== 'boolean') {
      throw new Error('Invalid pinned flag: expected boolean');
    }

    return this.enqueueForAddon(addonId, async () => {
      const envelope = await this.installedStore.setPinned(addonId, pinned);
      return [...envelope.addons];
    });
  }

  public async setAutoUpdate(
    addonId: string,
    autoUpdate: boolean
  ): Promise<InstalledAddonRecord[]> {
    assertValidAddonId(addonId);
    if (typeof autoUpdate !== 'boolean') {
      throw new Error('Invalid autoUpdate flag: expected boolean');
    }

    return this.enqueueForAddon(addonId, async () => {
      const envelope = await this.installedStore.setAutoUpdate(addonId, autoUpdate);
      return [...envelope.addons];
    });
  }

  public async setExternalExecutable(
    addonId: string,
    exePath: string | null
  ): Promise<InstalledAddonRecord[]> {
    assertValidAddonId(addonId);
    if (exePath !== null && typeof exePath !== 'string') {
      throw new Error('Invalid external executable path: expected string or null');
    }

    return this.enqueueForAddon(addonId, async () => {
      if (exePath === null) {
        const envelope = await this.installedStore.setExternalExecutablePath(addonId, null);
        return [...envelope.addons];
      }

      const existing = (await this.installedStore.load()).addons.find(
        (entry) => entry.id === addonId
      );
      if (!existing || !existing.manifest) {
        throw new AddonError(
          'EXTERNAL_EXECUTABLE_INVALID',
          `Add-on "${addonId}" is not installed`,
          { addonId }
        );
      }
      if (!existing.manifest.externalExecutable) {
        throw new AddonError(
          'EXTERNAL_EXECUTABLE_INVALID',
          `Add-on "${addonId}" does not declare externalExecutable`,
          { addonId }
        );
      }

      const validatedPath = await validateExternalExecutablePath(
        this.fs,
        exePath,
        existing.manifest.externalExecutable
      );
      const envelope = await this.installedStore.setExternalExecutablePath(addonId, validatedPath);
      return [...envelope.addons];
    });
  }

  public async setGameAddonConfig(
    gameKey: string,
    config: GameAddonConfig
  ): Promise<GameAddonConfig[]> {
    assertValidGameKey(gameKey);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Invalid GameAddonConfig payload');
    }
    assertValidAddonId(config.addonId);

    if (this.playtimeSessionManager.isGameActive(gameKey)) {
      throw new Error(`Cannot modify add-on configuration while game "${gameKey}" is active`);
    }

    return this.enqueueForAddon(config.addonId, async () => {
      if (this.playtimeSessionManager.isGameActive(gameKey)) {
        throw new Error(`Cannot modify add-on configuration while game "${gameKey}" is active`);
      }
      return this.libraryState.setGameAddonConfig(gameKey, config);
    });
  }

  public async removeGameAddonConfig(
    gameKey: string,
    addonId: string
  ): Promise<GameAddonConfig[]> {
    assertValidGameKey(gameKey);
    assertValidAddonId(addonId);

    if (this.playtimeSessionManager.isGameActive(gameKey)) {
      throw new Error(`Cannot remove add-on configuration while game "${gameKey}" is active`);
    }

    return this.enqueueForAddon(addonId, async () => {
      if (this.playtimeSessionManager.isGameActive(gameKey)) {
        throw new Error(`Cannot remove add-on configuration while game "${gameKey}" is active`);
      }
      return this.libraryState.removeGameAddonConfig(gameKey, addonId);
    });
  }

  public async listInstalled(): Promise<InstalledAddonRecord[]> {
    const envelope = await this.installedStore.load();
    return [...envelope.addons];
  }

  public async listForGame(gameKey: string): Promise<GameAddonCompatibilityEntry[]> {
    assertValidGameKey(gameKey);
    const [installedEnvelope, gameRecord] = await Promise.all([
      this.installedStore.load(),
      this.libraryState.getGameRecord(gameKey),
    ]);

    const rawEngine = typeof gameRecord?.engine === 'string' ? gameRecord.engine : null;
    const engineInput = mapStoredEngineToCompatibilityInput(rawEngine);

    return installedEnvelope.addons.map((record) => ({
      record,
      compatibility: record.manifest
        ? evaluateEngineCompatibility(engineInput, record.manifest.engineCompatibility)
        : 'incompatible',
    }));
  }

  private async runGuardedAutoUpdateForAddon(
    addonId: string,
    manifest: AddonManifest
  ): Promise<InstalledAddonRecord | null> {
    this.assertNotDisposed();

    return this.enqueueForAddon(addonId, async () => {
      this.assertNotDisposed();

      const existing = (await this.installedStore.load()).addons.find(
        (entry) => entry.id === addonId
      );
      if (!existing || existing.autoUpdate === false) {
        return null;
      }
      if (compareSemver(manifest.version, existing.version) <= 0) {
        return existing;
      }
      if (
        manifest.minAppVersion &&
        compareSemver(this.appVersion, manifest.minAppVersion) < 0
      ) {
        return existing;
      }
      if (await this.isAddonUsedByActiveGame(addonId)) {
        return existing;
      }
      if (this.taskRunner.hasTaskForAddon(addonId)) {
        return existing;
      }

      const updatedRecord = await this.installer.install(manifest, {
        currentAppVersion: this.appVersion,
        targetOs: this.resolveTargetOs(),
        targetArch: this.targetArch,
        signal: this.disposeAbortController.signal,
      });

      const preserved: InstalledAddonRecord = {
        ...updatedRecord,
        pinned: existing.pinned,
        autoUpdate: existing.autoUpdate,
        installedAt: existing.installedAt,
        ...(existing.externalExecutablePath !== undefined
          ? { externalExecutablePath: existing.externalExecutablePath }
          : {}),
      };
      await this.installedStore.upsert(preserved);
      return preserved;
    });
  }

  private async syncRegistryAndAutoUpdate(): Promise<SyncCatalogResult> {
    this.assertNotDisposed();
    const signal = this.disposeAbortController.signal;

    let envelope: RegistryCacheEnvelope;
    let offline = false;

    try {
      envelope = await this.registryClient.fetchRegistry(undefined, { signal });
      await this.fs.mkdir(this.addonsDir, { recursive: true });
      await this.fs.writeFileAtomic(this.registryCachePath, JSON.stringify(envelope, null, 2));
    } catch (err) {
      if (isAddonError(err) && err.code === 'SSRF_BLOCKED') {
        throw err;
      }
      if (this.isDisposed || signal.aborted) {
        throw err;
      }
      const cached = await this.registryClient.loadCache(this.registryCachePath);
      if (!cached) {
        throw err;
      }
      this.logger.warn('[ADDONS][REGISTRY] Falling back to cached add-on registry', {
        operation: 'registry.offlineFallback',
        errorChain: extractSanitizedCauseChain(err),
      });
      envelope = cached;
      offline = true;
    }

    let updateSummary: AddonCatalogUpdateSummary | undefined;

    if (!offline && !this.isDisposed && !signal.aborted) {
      const installed = (await this.installedStore.load()).addons;
      updateSummary = await executePlannedAddonUpdates({
        installed,
        catalog: envelope.addons,
        appVersion: this.appVersion,
        concurrency: MAX_AUTO_UPDATE_CONCURRENCY,
        signal,
        isAddonBlocked: async (addonId) =>
          (await this.isAddonUsedByActiveGame(addonId)) ||
          this.taskRunner.hasTaskForAddon(addonId),
        applyUpdate: async ({ addonId, manifest }) => {
          const res = await this.runGuardedAutoUpdateForAddon(addonId, manifest);
          return res !== null && compareSemver(res.version, manifest.version) >= 0;
        },
        onUpdateError: ({ addonId, manifest }, err) => {
          console.warn('[ADDONS][AUTO_UPDATE] Guarded auto-update failed:', {
            addonId: sanitizeUserPaths(addonId),
            targetVersion: manifest.version,
            errorChain: extractSanitizedCauseChain(err),
          });
        },
      });
    }

    return {
      addons: envelope.addons,
      lastSyncedAt: envelope.lastSyncedAt,
      offline,
      ...(updateSummary ? { updateSummary } : {}),
    };
  }

  public async listCatalog(gameKey?: string): Promise<ListCatalogResult> {
    this.assertNotDisposed();
    if (gameKey !== undefined) {
      assertValidGameKey(gameKey);
    }

    if (!this.inFlightSyncPromise) {
      const promise = this.syncRegistryAndAutoUpdate();
      this.inFlightSyncPromise = promise;
      promise
        .finally(() => {
          if (this.inFlightSyncPromise === promise) {
            this.inFlightSyncPromise = null;
          }
        })
        .catch(() => {});
    }

    const syncResult = await this.inFlightSyncPromise;
    this.lastKnownCatalog = syncResult.addons;

    if (gameKey === undefined) {
      return syncResult;
    }

    const gameRecord = await this.libraryState.getGameRecord(gameKey);
    const rawEngine = typeof gameRecord?.engine === 'string' ? gameRecord.engine : null;
    const engineInput = mapStoredEngineToCompatibilityInput(rawEngine);

    const compatibility: Record<string, EngineCompatibilityResult> = {};
    for (const manifest of syncResult.addons) {
      compatibility[manifest.id] = evaluateEngineCompatibility(
        engineInput,
        manifest.engineCompatibility
      );
    }

    return {
      ...syncResult,
      compatibility,
    };
  }

  private readChunkWithAbort(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal
  ): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? createAbortError());
    }
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? createAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  public async getDoc(addonId: string, docType: AddonDocType): Promise<string | null> {
    assertValidAddonId(addonId);
    if (!Object.hasOwn(DOC_TYPE_CONFIG, docType)) {
      throw new Error(`Invalid docType: ${String(docType)}`);
    }
    const { filenames, remoteKey } = DOC_TYPE_CONFIG[docType];

    const installedEnvelope = await this.installedStore.load();
    const installedRecord = installedEnvelope.addons.find((entry) => entry.id === addonId);

    let manifest: AddonManifest | undefined = installedRecord?.manifest;
    if (!manifest) {
      if (this.lastKnownCatalog) {
        manifest = this.lastKnownCatalog.find((entry) => entry.id === addonId);
      }
      if (!manifest) {
        const cached = await this.registryClient.loadCache(this.registryCachePath);
        if (cached) {
          this.lastKnownCatalog = cached.addons;
          manifest = cached.addons.find((entry) => entry.id === addonId);
        }
      }
    }

    if (!installedRecord && !manifest) {
      return null;
    }

    if (installedRecord) {
      const normAddonsDir = this.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
      const installDir = installedRecord.installDir ?? `${normAddonsDir}/${installedRecord.id}`;

      let installDirReal: string | null = null;
      try {
        installDirReal = await this.fs.realpath(installDir);
      } catch (err) {
        if (getErrCode(err) !== 'ENOENT') {
          throw err;
        }
      }

      if (installDirReal !== null) {
        const normInstallDirReal = installDirReal.replace(/\\/g, '/').replace(/\/+$/, '');
        for (const fileName of filenames) {
          const candidate = `${normInstallDirReal}/${fileName}`;

          let candidateReal: string | null = null;
          let docStat: Awaited<ReturnType<IAddonFileSystem['stat']>> | null = null;
          let isSymlink = false;

          try {
            candidateReal = await this.fs.realpath(candidate);
            const candidateLstat = await this.fs.lstat(candidate);
            isSymlink = candidateLstat.isSymbolicLink();
            if (!isSymlink && isStrictlyContained(normInstallDirReal, candidateReal)) {
              docStat = await this.fs.stat(candidateReal);
            }
          } catch (err) {
            if (getErrCode(err) !== 'ENOENT') {
              throw err;
            }
            candidateReal = null;
            docStat = null;
          }

          if (candidateReal !== null) {
            if (isSymlink || !isStrictlyContained(normInstallDirReal, candidateReal)) {
              throw new AddonError(
                'PATH_CONTAINMENT_VIOLATION',
                `Local ${fileName} violates add-on directory containment`,
                { operation: 'addons.getDoc.local', addonId }
              );
            }

            if (docStat !== null) {
              if (!docStat.isFile()) {
                throw new AddonError(
                  'PATH_CONTAINMENT_VIOLATION',
                  `Local ${fileName} is not a regular file`,
                  { operation: 'addons.getDoc.local', addonId }
                );
              }
              if (docStat.size > MAX_ADDON_DOC_BYTES) {
                throw new AddonError(
                  'ARCHIVE_LIMIT_EXCEEDED',
                  `Local ${fileName} size (${docStat.size}) exceeds ${MAX_ADDON_DOC_BYTES} bytes`,
                  { operation: 'addons.getDoc.local', addonId, maxBytes: MAX_ADDON_DOC_BYTES }
                );
              }
              const content = await this.fs.readFile(candidateReal, 'utf8');
              return typeof content === 'string' ? content : content.toString('utf8');
            }
          }
        }
      }
    }

    const remoteUrl = manifest?.[remoteKey];
    if (!remoteUrl) {
      return null;
    }

    const controller = new AbortController();
    const disposeSignal = this.disposeAbortController.signal;
    const onDisposeAbort = () => {
      controller.abort(disposeSignal.reason ?? createAbortError('AddonHostService disposed'));
    };
    if (this.isDisposed || disposeSignal.aborted) {
      onDisposeAbort();
    } else {
      disposeSignal.addEventListener('abort', onDisposeAbort, { once: true });
    }

    const timer = setTimeout(() => {
      controller.abort(
        new DOMException(
          `Remote ${docType} fetch timed out after ${this.docFetchTimeoutMs}ms`,
          'TimeoutError'
        )
      );
    }, this.docFetchTimeoutMs);
    timer.unref?.();

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let onStreamAbort: (() => void) | undefined;
    let streamCompleted = false;

    try {
      controller.signal.throwIfAborted();

      const response = await safeFetch(remoteUrl, {
        fetchFn: this.fetchFn,
        ssrfValidator: this.ssrfValidator,
        timeoutMs: this.docFetchTimeoutMs,
        signal: controller.signal,
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        console.warn('[ADDONS][GET_DOC] Remote doc fetch failed with non-2xx status:', {
          addonId: sanitizeUserPaths(addonId),
          docType,
          status: response.status,
        });
        throw new AddonError(
          'REGISTRY_FETCH_FAILED',
          `Remote ${docType} fetch failed with HTTP ${response.status}`,
          { operation: 'addons.getDoc.remote', status: response.status }
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
        const contentLength = Number(contentLengthHeader);
        if (Number.isFinite(contentLength) && contentLength > MAX_DOC_BYTES_CONST) {
          await response.body?.cancel().catch(() => {});
          console.warn('[ADDONS][GET_DOC] Remote doc Content-Length exceeds limit:', {
            addonId: sanitizeUserPaths(addonId),
            docType,
            maxBytes: MAX_ADDON_DOC_BYTES,
            contentLength,
          });
          throw new AddonError(
            'ARCHIVE_LIMIT_EXCEEDED',
            `Remote ${docType} Content-Length (${contentLength}) exceeds ${MAX_ADDON_DOC_BYTES} bytes`,
            { operation: 'addons.getDoc.remote', maxBytes: MAX_ADDON_DOC_BYTES }
          );
        }
      }

      if (!response.body) {
        return '';
      }

      reader = response.body.getReader();
      const activeReader = reader;
      onStreamAbort = () => {
        void activeReader.cancel(controller.signal.reason).catch(() => {});
      };
      if (controller.signal.aborted) {
        onStreamAbort();
      } else {
        controller.signal.addEventListener('abort', onStreamAbort, { once: true });
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      while (true) {
        controller.signal.throwIfAborted();
        const { done, value } = await this.readChunkWithAbort(activeReader, controller.signal);
        if (done) {
          streamCompleted = true;
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_ADDON_DOC_BYTES) {
            console.warn('[ADDONS][GET_DOC] Remote doc stream exceeded maximum byte cap:', {
              addonId: sanitizeUserPaths(addonId),
              docType,
              maxBytes: MAX_ADDON_DOC_BYTES,
            });
            throw new AddonError(
              'ARCHIVE_LIMIT_EXCEEDED',
              `Remote ${docType} response exceeded ${MAX_ADDON_DOC_BYTES} bytes`,
              { operation: 'addons.getDoc.remote', maxBytes: MAX_ADDON_DOC_BYTES }
            );
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }

      controller.signal.throwIfAborted();
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      clearTimeout(timer);
      disposeSignal.removeEventListener('abort', onDisposeAbort);
      if (onStreamAbort) {
        controller.signal.removeEventListener('abort', onStreamAbort);
      }
      if (reader) {
        if (!streamCompleted) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore if lock was already released
        }
      }
    }
  }

  public async listSentRequests(): Promise<SentRequestRecord[]> {
    return this.sentRequestsStore.list();
  }

  public async createSentRequest(input: CreateSentRequestInput): Promise<CreateSentRequestResult> {
    return this.sentRequestsStore.create(input);
  }

  public async updateSentRequestIssueUrl(
    id: string,
    issueUrl: string | null
  ): Promise<SentRequestRecord> {
    return this.sentRequestsStore.updateIssueUrl(id, issueUrl);
  }

  public async deleteSentRequest(id: string): Promise<boolean> {
    return this.sentRequestsStore.delete(id);
  }

  public async enqueueAddonTask(params: EnqueueAddonTaskParams): Promise<AddonTaskRecord> {
    this.assertNotDisposed();
    assertValidGameKey(params.gameKey);
    assertValidAddonId(params.addonId);
    if (typeof params.actionId !== 'string' || params.actionId.trim().length === 0) {
      throw new AddonError('TASK_ACTION_NOT_FOUND', 'Invalid or empty task actionId');
    }

    const [installedEnvelope, rawGameRecord] = await Promise.all([
      this.installedStore.load(),
      this.libraryState.getGameRecord(params.gameKey),
    ]);
    this.assertNotDisposed();

    const record = installedEnvelope.addons.find((entry) => entry.id === params.addonId);
    if (!record || !record.manifest || record.manifest.strategy !== 'task') {
      throw new AddonError(
        'TASK_ACTION_NOT_FOUND',
        `Task add-on "${params.addonId}" is not installed`,
        { addonId: params.addonId }
      );
    }

    const action = record.manifest.actions.find((entry) => entry.id === params.actionId);
    if (!action) {
      throw new AddonError(
        'TASK_ACTION_NOT_FOUND',
        `Action "${params.actionId}" not found on add-on "${params.addonId}"`,
        { addonId: params.addonId, actionId: params.actionId }
      );
    }

    const validatedInputs = validateTaskActionInputs(action.inputSchema, params.inputs);

    const variants = record.manifest.variants;
    const variantIndex = this.selectVariantIndex(record) ?? 0;
    const variant = variants?.[variantIndex];
    const hasExternalExeSpec = record.manifest.externalExecutable !== undefined;
    if (
      (variants && variants.length > 0 && !variant) ||
      (!hasExternalExeSpec && !variant?.entryPoint)
    ) {
      throw new AddonError(
        'VARIANT_NOT_FOUND',
        `No runnable variant found for add-on "${params.addonId}"`,
        { addonId: params.addonId }
      );
    }

    const gameRecord = rawGameRecord as StoredGameRecord | null;
    if (
      !gameRecord ||
      typeof gameRecord.folderPath !== 'string' ||
      gameRecord.folderPath.trim().length === 0
    ) {
      throw new AddonError(
        'TASK_INVALID_INPUT',
        `Game "${params.gameKey}" does not have a valid folderPath`,
        { gameKey: params.gameKey }
      );
    }

    const gameDir = normalizeGameDirPath(gameRecord.folderPath);
    const rawExe =
      typeof (gameRecord as { exePath?: unknown }).exePath === 'string'
        ? ((gameRecord as { exePath?: string }).exePath ?? '').trim()
        : '';
    const gameExe = rawExe.length > 0 ? normalizeGameDirPath(rawExe) : '';
    const rawGameName =
      typeof (gameRecord as { title?: unknown }).title === 'string'
        ? ((gameRecord as { title?: string }).title ?? '').trim()
        : typeof (gameRecord as { name?: unknown }).name === 'string'
          ? ((gameRecord as { name?: string }).name ?? '').trim()
          : '';
    const gameName = rawGameName.length > 0 ? rawGameName : undefined;

    const normAddonsDir = this.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const addonDir = record.installDir ?? `${normAddonsDir}/${record.id}`;
    const addonDataDir = await this.ensureAddonDataDir(record.id);
    this.assertNotDisposed();

    const gameAddonCfg = Array.isArray(gameRecord.addons)
      ? gameRecord.addons.find((entry) => entry && entry.addonId === params.addonId)
      : undefined;

    const args = interpolateTaskArgs(action.argsTemplate, {
      builtIns: {
        gameDir,
        gameExe,
        gameKey: params.gameKey,
        addonDir,
        addonDataDir,
        ...(record.externalExecutablePath !== undefined
          ? { externalExe: record.externalExecutablePath }
          : {}),
      },
      actionInputs: validatedInputs,
      addonSettings: gameAddonCfg?.settings,
      inputSchema: action.inputSchema,
    });

    const credSchema = record.manifest.credentialsSchema;
    if (credSchema && credSchema.length > 0) {
      const credStatus = await this.credentialVault.getStatus(params.addonId, credSchema);
      this.assertNotDisposed();
      const missingRequired = credSchema
        .filter((field) => field.required === true && !credStatus.configured[field.key])
        .map((field) => field.key);
      if (missingRequired.length > 0) {
        throw new AddonError(
          'CREDENTIAL_MISSING',
          `Missing required credentials for "${record.manifest.name}": ${missingRequired.join(', ')}`,
          { addonId: params.addonId, missingKeys: missingRequired }
        );
      }
    }

    // Synchronous re-check immediately before synchronous taskRunner.enqueue() with zero awaits between them
    const mutatesGameFiles = action.mutatesGameFiles !== false;
    if (
      mutatesGameFiles &&
      (this.playtimeSessionManager.isGameActive(params.gameKey) ||
        this.launchingGameKeys.has(params.gameKey))
    ) {
      throw new AddonError(
        'TASK_GAME_ACTIVE_CONFLICT',
        `Cannot run file-mutating task "${action.label}" while game "${params.gameKey}" is active or launching`,
        { gameKey: params.gameKey, addonId: params.addonId, actionId: params.actionId }
      );
    }

    const taskBaseEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(taskBaseEnv)) {
      const upper = key.toUpperCase();
      if (upper === 'YUMESHELF_ADDON_DATA_DIR' || upper === 'YUMESHELF_EXTERNAL_EXE') {
        delete taskBaseEnv[key];
      }
    }
    taskBaseEnv.YUMESHELF_ADDON_DATA_DIR = addonDataDir;
    if (record.externalExecutablePath !== undefined) {
      taskBaseEnv.YUMESHELF_EXTERNAL_EXE = record.externalExecutablePath;
    }

    return this.taskRunner.enqueue({
      gameKey: params.gameKey,
      ...(gameName !== undefined ? { gameName } : {}),
      addonId: record.id,
      addonName: record.manifest.name,
      actionId: action.id,
      actionLabel: action.label,
      addonDir,
      ...(variant?.entryPoint !== undefined ? { entryPoint: variant.entryPoint } : {}),
      ...(record.externalExecutablePath !== undefined
        ? { externalExecutablePath: record.externalExecutablePath }
        : {}),
      ...(record.manifest.externalExecutable !== undefined
        ? { externalExecutableSpec: record.manifest.externalExecutable }
        : {}),
      args,
      ...(variant?.entryPoint !== undefined ? { cwd: addonDir } : {}),
      env: taskBaseEnv,
      ...(action.progressFormat !== undefined ? { progressFormat: action.progressFormat } : {}),
      ...(action.progressRegex !== undefined ? { progressRegex: action.progressRegex } : {}),
      mutatesGameFiles,
      cancellable: action.cancellable !== false,
      ...(credSchema && credSchema.length > 0
        ? {
            resolveEnv: async () => {
              const currentInstalled = (await this.installedStore.load()).addons.find(
                (entry) => entry.id === params.addonId
              );
              if (!currentInstalled || !currentInstalled.manifest) {
                throw new AddonError(
                  'TASK_EXEC_BLOCKED',
                  `Add-on "${params.addonId}" is no longer installed`,
                  { addonId: params.addonId }
                );
              }
              const currentSchema = currentInstalled.manifest.credentialsSchema ?? credSchema;
              const resolved = await this.credentialVault.resolveEnvForAddon(
                params.addonId,
                currentSchema
              );
              if (resolved.missingRequired.length > 0) {
                throw new AddonError(
                  'CREDENTIAL_MISSING',
                  `Missing required credentials for "${currentInstalled.manifest.name}": ${resolved.missingRequired.join(', ')}`,
                  { addonId: params.addonId, missingKeys: resolved.missingRequired }
                );
              }
              const safeCredEnv: Record<string, string> = {};
              for (const [key, val] of Object.entries(resolved.env)) {
                const upper = key.toUpperCase();
                if (upper !== 'YUMESHELF_ADDON_DATA_DIR' && upper !== 'YUMESHELF_EXTERNAL_EXE') {
                  safeCredEnv[key] = val;
                }
              }
              safeCredEnv.YUMESHELF_ADDON_DATA_DIR = addonDataDir;
              if (record.externalExecutablePath !== undefined) {
                safeCredEnv.YUMESHELF_EXTERNAL_EXE = record.externalExecutablePath;
              }
              return { env: safeCredEnv, secretValues: resolved.secretValues };
            },
          }
        : {}),
    });
  }

  private async requireInstalledCredentialsSchema(
    addonId: string
  ): Promise<readonly AddonCredentialField[]> {
    const installed = (await this.installedStore.load()).addons.find(
      (entry) => entry.id === addonId
    );
    if (
      !installed ||
      !installed.manifest ||
      !Array.isArray(installed.manifest.credentialsSchema) ||
      installed.manifest.credentialsSchema.length === 0
    ) {
      throw new AddonError(
        'CREDENTIAL_INVALID_KEY',
        `Add-on "${addonId}" is not installed or does not declare credentialsSchema`,
        { addonId }
      );
    }
    return installed.manifest.credentialsSchema;
  }

  public async getAddonCredentialsStatus(addonId: string): Promise<AddonCredentialStatus> {
    assertValidAddonId(addonId);
    const schema = await this.requireInstalledCredentialsSchema(addonId);
    return this.credentialVault.getStatus(addonId, schema);
  }

  public async setAddonCredential(addonId: string, key: string, value: string): Promise<void> {
    assertValidAddonId(addonId);
    const schema = await this.requireInstalledCredentialsSchema(addonId);
    if (!schema.some((field) => field.key === key)) {
      throw new AddonError(
        'CREDENTIAL_INVALID_KEY',
        `Undeclared credential key "${key}" for add-on "${addonId}"`,
        { addonId, key }
      );
    }
    await this.credentialVault.setCredential(addonId, key, value);
  }

  public async deleteAddonCredential(addonId: string, key: string): Promise<void> {
    assertValidAddonId(addonId);
    const schema = await this.requireInstalledCredentialsSchema(addonId);
    if (!schema.some((field) => field.key === key)) {
      throw new AddonError(
        'CREDENTIAL_INVALID_KEY',
        `Undeclared credential key "${key}" for add-on "${addonId}"`,
        { addonId, key }
      );
    }
    await this.credentialVault.deleteCredential(addonId, key);
  }

  public async cancelAddonTask(taskId: string): Promise<boolean> {
    return this.taskRunner.cancel(taskId);
  }

  public listAddonTasks(): AddonTaskListSnapshot {
    return this.taskRunner.listTasks();
  }

  public onTaskEvent(listener: (event: AddonTaskEvent) => void): () => void {
    return this.taskRunner.onTaskEvent(listener);
  }
}

const MAX_DOC_BYTES_CONST = MAX_ADDON_DOC_BYTES;
