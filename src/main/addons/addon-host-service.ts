import {
  AddonCatalogCoordinator,
  AddonDocFetcher,
  AddonError,
  AddonLifecycleEngine,
  AddonRegistryClient,
  AddonSessionCoordinator,
  CompanionSupervisor,
  InstalledAddonStore,
  NodeAddonFileSystem,
  SSRFValidator,
  SentRequestsStore,
  TaskRunnerService,
  resolveDefaultAddonDataDir,
  resolveRegistryUrlFromEnv,
  type AddonCredentialField,
  type AddonDocType,
  type AddonInstallProgressEvent,
  type AddonInstaller,
  type AddonLogger,
  type AddonManifest,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type CreateSentRequestInput,
  type CreateSentRequestResult,
  type EnqueueAddonTaskParams,
  type GameAddonCompatibilityEntry,
  type GameAddonConfig,
  type IAddonFileSystem,
  type InstalledAddonRecord,
  type KillTreeFn,
  type ListCatalogResult,
  type LocalArchiveImporter,
  type SentRequestRecord,
  type SessionGameRecordView,
  type TaskSpawnFn,
} from '@yumeshelf/addons';
import type { GameEngineProfile } from '@yumeshelf/engine';
import { buildLogicalGameId } from '../library-state/continuity';
import type { StoredGameRecord } from '../library-state/migrations';
import { isSafeRecordKey } from '../../shared/object-guards';
import type { PlaytimeSessionManager } from '../playtime-session-manager';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
import {
  AddonCredentialVault,
  type AddonCredentialStatus,
} from './addon-credential-vault';

export {
  MAX_ADDON_DOC_BYTES,
  MAX_AUTO_UPDATE_CONCURRENCY,
  MAX_RECOVERY_CONCURRENCY,
  MIGRATED_AUTO_INSTALL_ALLOWLIST,
  normalizeGameDirPath,
  type AddonDocType,
  type AddonInstallProgressEvent,
  type EnqueueAddonTaskParams,
  type GameAddonCompatibilityEntry,
  type GameVariantProfile,
  type ListCatalogResult,
  type SyncCatalogResult,
} from '@yumeshelf/addons';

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
  readonly nodeExecutablePath?: string;
  readonly taskSpawnFn?: TaskSpawnFn;
  readonly taskKillTreeFn?: KillTreeFn;
  readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;
  readonly credentialVault?: AddonCredentialVault;
  readonly docFetchTimeoutMs?: number;
  readonly targetPlatform?: NodeJS.Platform;
  readonly targetArch?: 'x64' | 'arm64' | 'x86';
  readonly inspectExecutable?: (
    exePath: string
  ) => Promise<Pick<GameEngineProfile, 'variant' | 'arch'>>;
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
  private readonly libraryState: AddonHostServiceOptions['libraryState'];
  private readonly playtimeSessionManager: AddonHostServiceOptions['playtimeSessionManager'];
  private readonly fs: IAddonFileSystem;
  private readonly fetchFn: typeof fetch;
  private readonly ssrfValidator: SSRFValidator;
  private readonly nowFn: () => number;
  private readonly logger: Required<AddonLogger>;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly targetArch: 'x64' | 'arm64' | 'x86';

  public readonly sentRequestsStore: SentRequestsStore;
  private readonly registryClient: AddonRegistryClient;
  private readonly installedStore: InstalledAddonStore;
  private readonly lifecycleEngine: AddonLifecycleEngine;
  private readonly companionSupervisor: CompanionSupervisor;
  private readonly taskRunner: TaskRunnerService;
  private readonly credentialVault: AddonCredentialVault;

  private readonly catalogCoordinator: AddonCatalogCoordinator;
  private readonly docFetcher: AddonDocFetcher;
  private readonly sessionCoordinator: AddonSessionCoordinator;

  private readonly disposeAbortController = new AbortController();
  private disposePromise: Promise<void> | null = null;
  private unsubscribeSessionHook: (() => void) | null = null;

  constructor(options: AddonHostServiceOptions) {
    this.libraryState = options.libraryState;
    this.playtimeSessionManager = options.playtimeSessionManager;
    this.fs = options.fs ?? new NodeAddonFileSystem();
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.ssrfValidator = options.ssrfValidator ?? new SSRFValidator();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.logger = createSanitizedAddonLogger(options.logger);
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.targetArch =
      options.targetArch ??
      (process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'x64');

    const normAddonsDir = options.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const addonDataDir = options.addonDataDir
      ? options.addonDataDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
      : resolveDefaultAddonDataDir(normAddonsDir);
    const registryCachePath = `${normAddonsDir}/registry-cache.json`;
    const installedStorePath = `${normAddonsDir}/installed.json`;

    this.sentRequestsStore =
      options.sentRequestsStore ??
      new SentRequestsStore({
        filePath: `${normAddonsDir}/sent-requests.json`,
        fs: this.fs,
        nowFn: this.nowFn,
        logger: this.logger,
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
        ...(options.nodeExecutablePath !== undefined
          ? { nodeExecutablePath: options.nodeExecutablePath }
          : {}),
        ...(options.taskSpawnFn !== undefined ? { spawnFn: options.taskSpawnFn } : {}),
        ...(options.taskKillTreeFn !== undefined ? { killTreeFn: options.taskKillTreeFn } : {}),
        ...(options.getBaseEnv !== undefined ? { getBaseEnv: options.getBaseEnv } : {}),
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

    this.catalogCoordinator = new AddonCatalogCoordinator({
      addonsDir: options.addonsDir,
      addonDataDir,
      appVersion: options.appVersion,
      fs: this.fs,
      fetchFn: this.fetchFn,
      ssrfValidator: this.ssrfValidator,
      nowFn: this.nowFn,
      logger: this.logger,
      registryCachePath,
      registryClient: this.registryClient,
      installedStore: this.installedStore,
      ...(options.installer !== undefined ? { installer: options.installer } : {}),
      ...(options.localArchiveImporter !== undefined
        ? { localArchiveImporter: options.localArchiveImporter }
        : {}),
      ...(options.localArchiveMaxUncompressedBytes !== undefined
        ? { localArchiveMaxUncompressedBytes: options.localArchiveMaxUncompressedBytes }
        : {}),
      targetPlatform: this.targetPlatform,
      targetArch: this.targetArch,
      signal: this.disposeAbortController.signal,
      sanitizeErrorMessage: (msg) => sanitizeUserPaths(msg),
      gameLibrary: {
        getGameEngine: async (gameKey) => {
          const gameRecord = await this.libraryState.getGameRecord(gameKey);
          return typeof gameRecord?.engine === 'string' ? gameRecord.engine : null;
        },
        isAddonUsedByActiveGame: (addonId) => this.isAddonUsedByActiveGame(addonId),
        pruneAddonFromAllGames: async (addonId) => {
          await this.libraryState.pruneAddonFromAllGames(addonId);
        },
        ...(this.libraryState.getPendingMigratedAddons
          ? {
              getPendingMigratedAddons: () => this.libraryState.getPendingMigratedAddons!(),
            }
          : {}),
        ...(this.libraryState.clearPendingMigratedAddon
          ? {
              clearPendingMigratedAddon: (addonId: string) =>
                this.libraryState.clearPendingMigratedAddon!(addonId),
            }
          : {}),
      },
      credentials: {
        clearAddonCredentials: async (addonId) => {
          try {
            await this.credentialVault.clearAddonCredentials(addonId);
          } catch (credErr) {
            if (credErr instanceof Error && credErr.message === 'FUTURE_SCHEMA_VERSION') {
              this.logger.warn('[ADDONS][UNINSTALL] Skipping credential clear in future-schema mode', {
                addonId: sanitizeUserPaths(addonId),
              });
              return;
            }
            throw credErr;
          }
        },
      },
      taskControl: {
        hasTaskForAddon: (addonId) => this.taskRunner.hasTaskForAddon(addonId),
        cancelByAddon: async (addonId) => {
          await this.taskRunner.cancelByAddon(addonId);
          return 0;
        },
      },
    });

    this.docFetcher = new AddonDocFetcher({
      addonsDir: options.addonsDir,
      fs: this.fs,
      installedStore: this.installedStore,
      registryClient: this.registryClient,
      registryCachePath,
      fetchFn: this.fetchFn,
      ssrfValidator: this.ssrfValidator,
      ...(options.docFetchTimeoutMs !== undefined
        ? { docFetchTimeoutMs: options.docFetchTimeoutMs }
        : {}),
      signal: this.disposeAbortController.signal,
      logger: this.logger,
      getLastKnownCatalog: () => this.catalogCoordinator.getLastKnownCatalog(),
      setLastKnownCatalog: (addons) => this.catalogCoordinator.setLastKnownCatalog(addons),
    });

    this.sessionCoordinator = new AddonSessionCoordinator({
      addonsDir: options.addonsDir,
      addonDataDir,
      fs: this.fs,
      installedStore: this.installedStore,
      lifecycleEngine: this.lifecycleEngine,
      companionSupervisor: this.companionSupervisor,
      taskRunner: this.taskRunner,
      targetPlatform: this.targetPlatform,
      targetArch: this.targetArch,
      ...(options.inspectExecutable !== undefined
        ? { inspectExecutable: options.inspectExecutable }
        : {}),
      ...(options.getBaseEnv !== undefined ? { getBaseEnv: options.getBaseEnv } : {}),
      signal: this.disposeAbortController.signal,
      logger: this.logger,
      gamePort: {
        getGameRecord: async (gameKey): Promise<SessionGameRecordView | null> => {
          const record = (await this.libraryState.getGameRecord(gameKey)) as StoredGameRecord | null;
          return record ?? null;
        },
        listAllGameFolderPaths: async () => {
          const db = await this.libraryState.loadDB();
          const allRecords: unknown[] = [
            ...Object.values(db?.games ?? {}),
            ...Object.values(db?.archivedGames ?? {}),
          ];
          const folderPaths: string[] = [];
          for (const rec of allRecords) {
            const folderPath =
              rec !== null && typeof rec === 'object'
                ? (rec as { folderPath?: unknown }).folderPath
                : undefined;
            if (typeof folderPath === 'string' && folderPath.trim().length > 0) {
              folderPaths.push(folderPath);
            }
          }
          return folderPaths;
        },
        isGameActive: (gameKey) => this.playtimeSessionManager.isGameActive(gameKey),
      },
      credentials: {
        getStatus: (addonId, schema) => this.credentialVault.getStatus(addonId, schema),
        resolveEnvForAddon: (addonId, schema) =>
          this.credentialVault.resolveEnvForAddon(addonId, schema),
      },
    });

    if (typeof this.playtimeSessionManager.registerSessionLifecycleHook === 'function') {
      this.unsubscribeSessionHook = this.playtimeSessionManager.registerSessionLifecycleHook({
        onBeforeLaunch: (ctx) => this.sessionCoordinator.prepareGameLaunch(ctx),
        onSessionTerminated: (ctx) => this.sessionCoordinator.terminateGameSession(ctx),
      });
    }
  }

  public getPendingAddonQueueCount(): number {
    return this.catalogCoordinator.getPendingQueueCount();
  }

  public onInstallProgress(listener: (event: AddonInstallProgressEvent) => void): () => void {
    return this.catalogCoordinator.onInstallProgress(listener);
  }

  public async recoverOnStartup(): Promise<void> {
    return this.sessionCoordinator.recoverCrashedSessions();
  }

  public async processPendingMigratedAddons(): Promise<void> {
    return this.catalogCoordinator.processPendingMigratedAddons();
  }

  public async dispose(): Promise<void> {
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

  public async install(
    target: string | AddonManifest,
    options?: { readonly onProgress?: (event: AddonInstallProgressEvent) => void }
  ): Promise<InstalledAddonRecord> {
    return this.catalogCoordinator.install(target, options);
  }

  public async importLocalArchive(archivePath: string): Promise<InstalledAddonRecord> {
    return this.catalogCoordinator.importLocalArchive(archivePath);
  }

  public async hasAddonData(addonId: string): Promise<boolean> {
    return this.catalogCoordinator.hasAddonData(addonId);
  }

  public async uninstall(
    addonId: string,
    options?: { readonly removeData?: boolean }
  ): Promise<void> {
    return this.catalogCoordinator.uninstall(addonId, options);
  }

  public async setPinned(addonId: string, pinned: boolean): Promise<InstalledAddonRecord[]> {
    return this.catalogCoordinator.setPinned(addonId, pinned);
  }

  public async setAutoUpdate(
    addonId: string,
    autoUpdate: boolean
  ): Promise<InstalledAddonRecord[]> {
    return this.catalogCoordinator.setAutoUpdate(addonId, autoUpdate);
  }

  public async setExternalExecutable(
    addonId: string,
    exePath: string | null
  ): Promise<InstalledAddonRecord[]> {
    return this.catalogCoordinator.setExternalExecutable(addonId, exePath);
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

    return this.catalogCoordinator.enqueueForAddon(config.addonId, async () => {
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

    return this.catalogCoordinator.enqueueForAddon(addonId, async () => {
      if (this.playtimeSessionManager.isGameActive(gameKey)) {
        throw new Error(`Cannot remove add-on configuration while game "${gameKey}" is active`);
      }
      return this.libraryState.removeGameAddonConfig(gameKey, addonId);
    });
  }

  public async listInstalled(): Promise<InstalledAddonRecord[]> {
    return this.catalogCoordinator.listInstalled();
  }

  public async listForGame(gameKey: string): Promise<GameAddonCompatibilityEntry[]> {
    return this.catalogCoordinator.listForGame(gameKey);
  }

  public async listCatalog(gameKey?: string): Promise<ListCatalogResult> {
    return this.catalogCoordinator.listCatalog(gameKey);
  }

  public async getDoc(addonId: string, docType: AddonDocType): Promise<string | null> {
    return this.docFetcher.getDoc(addonId, docType);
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
    return this.sessionCoordinator.enqueueTask(params);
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
