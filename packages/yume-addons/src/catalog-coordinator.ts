import { AsyncLocalStorage } from 'node:async_hooks';
import {
  evaluateEngineCompatibility,
  mapStoredEngineToCompatibilityInput,
  type EngineCompatibilityResult,
} from '@yumeshelf/engine';
import { MAX_ADDON_DOC_BYTES } from './doc-fetcher.js';
import { AddonError, isAddonError } from './errors.js';
import { validateExternalExecutablePath } from './external-executable.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import { InstalledAddonStore } from './installed-store.js';
import {
  AddonInstaller,
  LocalArchiveImporter,
  resolveContainedAddonDataPath,
} from './installer.js';
import { compareSemver, parseAddonManifest } from './manifest-parser.js';
import { dirnameCrossPlatform, resolveDefaultAddonDataDir } from './path-utils.js';
import {
  AddonRegistryClient,
  resolveRegistryUrlFromEnv,
  type RegistryCacheEnvelope,
} from './registry.js';
import { SSRFValidator } from './ssrf-validator.js';
import {
  NOOP_LOGGER,
  safeLog,
  type AddonCatalogUpdateSummary,
  type AddonLogger,
  type AddonManifest,
  type InstalledAddonRecord,
} from './types.js';
import { executePlannedAddonUpdates } from './update-planner.js';
import { assertValidAddonId, assertValidGameKey } from './validation-utils.js';
import { DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES, ZipExtractor } from './zip-extractor.js';

export const MAX_AUTO_UPDATE_CONCURRENCY = 3;

export const MIGRATED_AUTO_INSTALL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  'background-chromium',
  'xunity-autotranslator',
]);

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

export interface IAddonGameLibraryPort {
  getGameEngine(gameKey: string): Promise<string | null>;
  isAddonUsedByActiveGame(addonId: string): Promise<boolean>;
  pruneAddonFromAllGames(addonId: string): Promise<void>;
  getPendingMigratedAddons?(): Promise<readonly string[]>;
  clearPendingMigratedAddon?(addonId: string): Promise<void>;
}

export interface IAddonCredentialClearPort {
  clearAddonCredentials(addonId: string): Promise<void>;
}

export interface IAddonTaskControlPort {
  hasTaskForAddon(addonId: string): boolean;
  cancelByAddon(addonId: string): Promise<number>;
}

export interface AddonCatalogCoordinatorOptions {
  readonly addonsDir: string;
  readonly addonDataDir?: string;
  readonly appVersion: string;
  readonly fs?: IAddonFileSystem;
  readonly fetchFn?: typeof fetch;
  readonly ssrfValidator?: SSRFValidator;
  readonly nowFn?: () => number;
  readonly logger?: AddonLogger;
  readonly registryCachePath?: string;
  readonly registryClient?: AddonRegistryClient;
  readonly installedStore?: InstalledAddonStore;
  readonly installer?: AddonInstaller;
  readonly localZipExtractor?: ZipExtractor;
  readonly localArchiveImporter?: LocalArchiveImporter;
  readonly localArchiveMaxUncompressedBytes?: number;
  readonly targetPlatform?: NodeJS.Platform;
  readonly targetArch?: 'x64' | 'arm64' | 'x86';
  readonly signal?: AbortSignal;
  readonly sanitizeErrorMessage?: (message: string) => string;
  readonly gameLibrary: IAddonGameLibraryPort;
  readonly credentials: IAddonCredentialClearPort;
  readonly taskControl: IAddonTaskControlPort;
}

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

export class AddonCatalogCoordinator {
  private readonly addonsDir: string;
  private readonly addonDataDir: string;
  private readonly appVersion: string;
  private readonly fs: IAddonFileSystem;
  private readonly fetchFn: typeof fetch;
  private readonly ssrfValidator: SSRFValidator;
  private readonly nowFn: () => number;
  private readonly logger: AddonLogger;
  private readonly registryCachePath: string;
  private readonly registryClient: AddonRegistryClient;
  private readonly installedStore: InstalledAddonStore;
  private readonly installer: AddonInstaller;
  private readonly localZipExtractor: ZipExtractor;
  private readonly localArchiveImporter: LocalArchiveImporter;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly targetArch: 'x64' | 'arm64' | 'x86';
  private readonly signal?: AbortSignal;
  private readonly sanitizeErrorMessage: (message: string) => string;
  private readonly gameLibrary: IAddonGameLibraryPort;
  private readonly credentials: IAddonCredentialClearPort;
  private readonly taskControl: IAddonTaskControlPort;

  private readonly addonQueues = new Map<string, Promise<void>>();
  private readonly installProgressListeners = new Set<(event: AddonInstallProgressEvent) => void>();
  private readonly downloadContext = new AsyncLocalStorage<{
    readonly addonId: string;
    readonly version: string;
  }>();
  private inFlightSyncPromise: Promise<SyncCatalogResult> | null = null;
  private lastKnownCatalog: readonly AddonManifest[] | null = null;

  constructor(options: AddonCatalogCoordinatorOptions) {
    this.addonsDir = options.addonsDir;
    this.appVersion = options.appVersion;
    this.fs = options.fs ?? new NodeAddonFileSystem();
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.ssrfValidator = options.ssrfValidator ?? new SSRFValidator();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.logger = options.logger ?? NOOP_LOGGER;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.targetArch =
      options.targetArch ??
      (process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'x64');
    this.signal = options.signal;
    this.sanitizeErrorMessage = options.sanitizeErrorMessage ?? ((m) => m);
    this.gameLibrary = options.gameLibrary;
    this.credentials = options.credentials;
    this.taskControl = options.taskControl;

    const normAddonsDir = this.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
    this.addonDataDir = options.addonDataDir
      ? options.addonDataDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
      : resolveDefaultAddonDataDir(normAddonsDir);
    this.registryCachePath = options.registryCachePath ?? `${normAddonsDir}/registry-cache.json`;
    const installedStorePath = `${normAddonsDir}/installed.json`;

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
    this.localZipExtractor =
      options.localZipExtractor ??
      new ZipExtractor(this.fs, {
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
      new LocalArchiveImporter(
        this.addonsDir,
        this.fs,
        this.localZipExtractor,
        this.installedStore,
        {
          nowFn: this.nowFn,
          logger: this.logger,
        }
      );
  }

  private resolveTargetOs(): 'win32' | 'linux' | 'darwin' {
    return this.targetPlatform === 'win32' || this.targetPlatform === 'darwin'
      ? this.targetPlatform
      : 'linux';
  }

  public getPendingQueueCount(): number {
    return this.addonQueues.size;
  }

  public getLastKnownCatalog(): readonly AddonManifest[] | null {
    return this.lastKnownCatalog;
  }

  public setLastKnownCatalog(addons: readonly AddonManifest[]): void {
    this.lastKnownCatalog = addons;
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
      const parsedTotal = contentLengthHeader !== null ? Number(contentLengthHeader) : Number.NaN;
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

  public enqueueForAddon<T>(addonId: string, fn: () => Promise<T>): Promise<T> {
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

    await this.fs.mkdir(dirnameCrossPlatform(this.registryCachePath), { recursive: true });
    const fetched = await this.registryClient.fetchRegistry(this.registryCachePath, {
      signal: this.signal,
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
    this.signal?.throwIfAborted();
    const manifest = await this.resolveManifestForInstall(target);
    assertValidAddonId(manifest.id);

    return this.enqueueForAddon(manifest.id, async () => {
      this.signal?.throwIfAborted();

      const existing = (await this.installedStore.load()).addons.find(
        (entry) => entry.id === manifest.id
      );
      if (existing && (await this.gameLibrary.isAddonUsedByActiveGame(manifest.id))) {
        throw new Error(
          `Cannot update add-on "${manifest.id}" while an active game session is using it`
        );
      }

      if (existing && this.taskControl.hasTaskForAddon(manifest.id)) {
        await this.taskControl.cancelByAddon(manifest.id);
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
              signal: this.signal,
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
        const rawMessage = err instanceof Error ? err.message : String(err);
        let safeMessage: string;
        try {
          safeMessage = this.sanitizeErrorMessage(rawMessage);
        } catch {
          safeMessage = 'Installation failed';
        }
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
    this.signal?.throwIfAborted();
    if (typeof archivePath !== 'string' || archivePath.trim().length === 0) {
      throw new Error('Invalid archivePath');
    }

    const manifestBuf = await this.localZipExtractor.readEntryBuffer(archivePath, 'manifest.json', {
      maxBytes: MAX_ADDON_DOC_BYTES,
      signal: this.signal,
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
      this.signal?.throwIfAborted();

      if (await this.gameLibrary.isAddonUsedByActiveGame(manifest.id)) {
        throw new Error(
          `Cannot import add-on "${manifest.id}" while an active game session is using it`
        );
      }

      if (this.taskControl.hasTaskForAddon(manifest.id)) {
        await this.taskControl.cancelByAddon(manifest.id);
      }

      const existing = (await this.installedStore.load()).addons.find(
        (entry) => entry.id === manifest.id
      );

      const updatedRecord = await this.localArchiveImporter.importArchive(archivePath, manifest, {
        currentAppVersion: this.appVersion,
        signal: this.signal,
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
      if (await this.gameLibrary.isAddonUsedByActiveGame(addonId)) {
        throw new Error(
          `Cannot uninstall add-on "${addonId}" while an active game session is using it`
        );
      }
      await this.taskControl.cancelByAddon(addonId);
      await this.installer.uninstall(
        addonId,
        removeData ? { removeData: true, addonDataDir: this.addonDataDir } : undefined
      );
      await this.gameLibrary.pruneAddonFromAllGames(addonId);
      await this.credentials.clearAddonCredentials(addonId);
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

  public async listInstalled(): Promise<InstalledAddonRecord[]> {
    const envelope = await this.installedStore.load();
    return [...envelope.addons];
  }

  public async listForGame(gameKey: string): Promise<GameAddonCompatibilityEntry[]> {
    assertValidGameKey(gameKey);
    const [installedEnvelope, rawEngine] = await Promise.all([
      this.installedStore.load(),
      this.gameLibrary.getGameEngine(gameKey),
    ]);

    const engineInput = mapStoredEngineToCompatibilityInput(rawEngine);

    return installedEnvelope.addons.map((record) => ({
      record,
      compatibility: record.manifest
        ? evaluateEngineCompatibility(engineInput, record.manifest.engineCompatibility)
        : 'incompatible',
    }));
  }

  public async runGuardedAutoUpdateForAddon(
    addonId: string,
    manifest: AddonManifest
  ): Promise<InstalledAddonRecord | null> {
    this.signal?.throwIfAborted();

    return this.enqueueForAddon(addonId, async () => {
      this.signal?.throwIfAborted();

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
      if (await this.gameLibrary.isAddonUsedByActiveGame(addonId)) {
        return existing;
      }
      if (this.taskControl.hasTaskForAddon(addonId)) {
        return existing;
      }

      const updatedRecord = await this.installer.install(manifest, {
        currentAppVersion: this.appVersion,
        targetOs: this.resolveTargetOs(),
        targetArch: this.targetArch,
        signal: this.signal,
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
    this.signal?.throwIfAborted();
    const signal = this.signal;

    let envelope: RegistryCacheEnvelope;
    let offline = false;

    try {
      envelope = await this.registryClient.fetchRegistry(undefined, { signal });
      await this.fs.mkdir(dirnameCrossPlatform(this.registryCachePath), { recursive: true });
      await this.fs.writeFileAtomic(this.registryCachePath, JSON.stringify(envelope, null, 2));
    } catch (err) {
      if (isAddonError(err) && err.code === 'SSRF_BLOCKED') {
        throw err;
      }
      if (signal?.aborted) {
        throw err;
      }
      const cached = await this.registryClient.loadCache(this.registryCachePath);
      if (!cached) {
        throw err;
      }
      safeLog(this.logger, 'warn', '[ADDONS][REGISTRY] Falling back to cached add-on registry', () => ({
        operation: 'registry.offlineFallback',
        error: err,
      }));
      envelope = cached;
      offline = true;
    }

    let updateSummary: AddonCatalogUpdateSummary | undefined;

    if (!offline && !signal?.aborted) {
      const installed = (await this.installedStore.load()).addons;
      updateSummary = await executePlannedAddonUpdates({
        installed,
        catalog: envelope.addons,
        appVersion: this.appVersion,
        concurrency: MAX_AUTO_UPDATE_CONCURRENCY,
        signal,
        isAddonBlocked: async (addonId) =>
          (await this.gameLibrary.isAddonUsedByActiveGame(addonId)) ||
          this.taskControl.hasTaskForAddon(addonId),
        applyUpdate: async ({ addonId, manifest }) => {
          const res = await this.runGuardedAutoUpdateForAddon(addonId, manifest);
          return res !== null && compareSemver(res.version, manifest.version) >= 0;
        },
        onUpdateError: ({ addonId, manifest }, err) => {
          safeLog(this.logger, 'warn', '[ADDONS][AUTO_UPDATE] Guarded auto-update failed', () => ({
            addonId,
            targetVersion: manifest.version,
            error: err,
          }));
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
    this.signal?.throwIfAborted();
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

    const rawEngine = await this.gameLibrary.getGameEngine(gameKey);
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

  public async processPendingMigratedAddons(): Promise<void> {
    if (this.signal?.aborted) {
      return;
    }
    const rawPending = (await this.gameLibrary.getPendingMigratedAddons?.()) ?? [];
    if (rawPending.length === 0) {
      return;
    }

    const allowlisted = [
      ...new Set(rawPending.filter((id) => MIGRATED_AUTO_INSTALL_ALLOWLIST.has(id))),
    ];
    if (allowlisted.length === 0) {
      return;
    }

    const installedEnvelope = await this.installedStore.load();
    const installedIds = new Set(installedEnvelope.addons.map((rec) => rec.id));
    const allowlistedPending: string[] = [];

    for (const addonId of allowlisted) {
      if (installedIds.has(addonId)) {
        await this.gameLibrary.clearPendingMigratedAddon?.(addonId);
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
      safeLog(
        this.logger,
        'warn',
        '[ADDONS][MIGRATION_AUTOINSTALL] Catalog sync failed; keeping migrated add-ons pending for next startup',
        () => ({
          pendingAddonIds: allowlistedPending,
          error: syncErr,
        })
      );
      return;
    }

    const catalogIds = new Set(catalog.addons.map((a) => a.id));
    for (const addonId of allowlistedPending) {
      if (this.signal?.aborted) {
        break;
      }
      if (!catalogIds.has(addonId)) {
        continue;
      }
      try {
        await this.install(addonId);
        await this.gameLibrary.clearPendingMigratedAddon?.(addonId);
      } catch (installErr) {
        safeLog(
          this.logger,
          'warn',
          '[ADDONS][MIGRATION_AUTOINSTALL] Failed to auto-install migrated add-on; keeping pending for next startup',
          () => ({
            addonId,
            error: installErr,
          })
        );
      }
    }
  }
}
