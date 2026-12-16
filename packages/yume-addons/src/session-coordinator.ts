import {
  YumeEngine,
  mapStoredEngineToCompatibilityInput,
} from '@yumeshelf/engine';
import type { CompanionSupervisor } from './companion-supervisor.js';
import { AddonError } from './errors.js';
import { NodeAddonFileSystem, type IAddonFileSystem } from './fs-adapter.js';
import type { InstalledAddonStore } from './installed-store.js';
import { resolveContainedAddonDataPath } from './installer.js';
import type { AddonLifecycleEngine, EnabledAddonInput } from './lifecycle-engine.js';
import {
  dirnameCrossPlatform,
  normalizeGameDirPath,
  resolveDefaultAddonDataDir,
} from './path-utils.js';
import { interpolateTaskArgs, validateTaskActionInputs } from './task-parser.js';
import type { TaskRunnerService } from './task-runner.js';
import {
  NOOP_LOGGER,
  safeLog,
  type AddonCredentialField,
  type AddonLogger,
  type AddonTaskRecord,
  type GameAddonConfig,
  type InstalledAddonRecord,
} from './types.js';
import { assertValidAddonId, assertValidGameKey } from './validation-utils.js';

export const MAX_RECOVERY_CONCURRENCY = 16;

const RESERVED_COMPANION_HOST_ENV_KEYS = new Set([
  'YUMESHELF_GAME_EXE',
  'YUMESHELF_GAME_DIR',
  'YUMESHELF_GAME_KEY',
  'YUMESHELF_HOST_PID',
  'YUMESHELF_ADDON_DATA_DIR',
  'YUMESHELF_EXTERNAL_EXE',
]);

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

export interface SessionGameRecordView {
  readonly folderPath?: string;
  readonly exePath?: string;
  readonly title?: string;
  readonly name?: string;
  readonly engine?: string | null;
  readonly addons?: readonly GameAddonConfig[];
}

export interface IAddonSessionGamePort {
  getGameRecord(gameKey: string): Promise<SessionGameRecordView | null>;
  listAllGameFolderPaths(): Promise<readonly string[]>;
  isGameActive(gameKey: string): boolean;
}

export interface IAddonCredentialReadPort {
  getStatus(
    addonId: string,
    schema: readonly AddonCredentialField[]
  ): Promise<{ readonly configured: Readonly<Record<string, boolean>> }>;
  resolveEnvForAddon(
    addonId: string,
    schema: readonly AddonCredentialField[]
  ): Promise<{
    readonly env: Readonly<Record<string, string>>;
    readonly secretValues: readonly string[];
    readonly missingRequired: readonly string[];
  }>;
}

export interface GameLaunchContext {
  readonly gameKey: string;
  readonly exePath: string;
  readonly launchParams?: { readonly env?: Readonly<Record<string, string | undefined>> };
}

export interface GameLaunchAddonResult {
  readonly launchArgs: readonly string[];
  readonly launchEnv: Readonly<Record<string, string>>;
}

export interface GameSessionTerminatedContext {
  readonly gameKey: string;
  readonly sessionId?: string;
}

export interface AddonSessionCoordinatorOptions {
  readonly addonsDir: string;
  readonly addonDataDir?: string;
  readonly fs?: IAddonFileSystem;
  readonly installedStore: InstalledAddonStore;
  readonly lifecycleEngine: AddonLifecycleEngine;
  readonly companionSupervisor: CompanionSupervisor;
  readonly taskRunner: TaskRunnerService;
  readonly gamePort: IAddonSessionGamePort;
  readonly credentials: IAddonCredentialReadPort;
  readonly targetPlatform?: NodeJS.Platform;
  readonly targetArch?: 'x64' | 'arm64' | 'x86';
  readonly inspectExecutable?: (
    exePath: string
  ) => Promise<{ readonly variant?: string; readonly arch?: string }>;
  readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;
  readonly hostPid?: number;
  readonly signal?: AbortSignal;
  readonly logger?: AddonLogger;
}

export class AddonSessionCoordinator {
  private readonly normAddonsDir: string;
  private readonly addonDataDir: string;
  private readonly fs: IAddonFileSystem;
  private readonly installedStore: InstalledAddonStore;
  private readonly lifecycleEngine: AddonLifecycleEngine;
  private readonly companionSupervisor: CompanionSupervisor;
  private readonly taskRunner: TaskRunnerService;
  private readonly gamePort: IAddonSessionGamePort;
  private readonly credentials: IAddonCredentialReadPort;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly targetArch: 'x64' | 'arm64' | 'x86';
  private readonly inspectExecutable: (
    exePath: string
  ) => Promise<{ readonly variant?: string; readonly arch?: string }>;
  private readonly getBaseEnv: () => Readonly<Record<string, string | undefined>>;
  private readonly hostPid: number;
  private readonly signal?: AbortSignal;
  private readonly logger: AddonLogger;

  private readonly activeSessionGameDirs = new Map<string, string>();
  private readonly launchingGameKeys = new Set<string>();

  constructor(options: AddonSessionCoordinatorOptions) {
    this.normAddonsDir = options.addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
    this.addonDataDir = options.addonDataDir
      ? options.addonDataDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
      : resolveDefaultAddonDataDir(this.normAddonsDir);
    this.fs = options.fs ?? new NodeAddonFileSystem();
    this.installedStore = options.installedStore;
    this.lifecycleEngine = options.lifecycleEngine;
    this.companionSupervisor = options.companionSupervisor;
    this.taskRunner = options.taskRunner;
    this.gamePort = options.gamePort;
    this.credentials = options.credentials;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.targetArch =
      options.targetArch ??
      (process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'x64');
    this.inspectExecutable =
      options.inspectExecutable ?? ((exePath) => YumeEngine.inspectExecutable(exePath));
    this.getBaseEnv = options.getBaseEnv ?? (() => process.env);
    this.hostPid = options.hostPid ?? process.pid;
    this.signal = options.signal;
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  private resolveTargetOs(): 'win32' | 'linux' | 'darwin' {
    return this.targetPlatform === 'win32' || this.targetPlatform === 'darwin'
      ? this.targetPlatform
      : 'linux';
  }

  private async ensureAddonDataDir(addonId: string): Promise<string> {
    const dataDir = resolveContainedAddonDataPath(this.addonDataDir, addonId);
    await this.fs.mkdir(dataDir, { recursive: true });
    return dataDir;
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

  public async prepareGameLaunch(
    context: GameLaunchContext
  ): Promise<GameLaunchAddonResult | undefined> {
    if (this.taskRunner.hasBlockingTaskForGame(context.gameKey)) {
      throw new AddonError(
        'GAME_LAUNCH_TASK_CONFLICT',
        `Cannot launch game "${context.gameKey}" while a file-mutating add-on task is active or queued`,
        { gameKey: context.gameKey }
      );
    }

    this.launchingGameKeys.add(context.gameKey);
    try {
      const gameRecord = await this.gamePort.getGameRecord(context.gameKey);
      const rawAddons = Array.isArray(gameRecord?.addons) ? gameRecord.addons : [];
      const enabledConfigs = rawAddons.filter(
        (entry) => entry && entry.enabled === true && typeof entry.addonId === 'string'
      );
      if (enabledConfigs.length === 0) {
        return undefined;
      }

      const installedEnvelope = await this.installedStore.load();
      const installedById = new Map(installedEnvelope.addons.map((rec) => [rec.id, rec]));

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
          safeLog(
            this.logger,
            'warn',
            '[ADDONS][LAUNCH] Failed to inspect game executable; falling back to stored engine profile',
            () => ({
              gameKey: context.gameKey,
              error: inspectErr,
            })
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
        const installDir = record.installDir ?? `${this.normAddonsDir}/${record.id}`;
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
          : dirnameCrossPlatform(context.exePath);
      const gameDir = normalizeGameDirPath(rawFolder);

      let prepared = false;
      try {
        const plan = await this.lifecycleEngine.prepareLaunch(gameDir, enabledInputs);
        prepared = true;

        for (const comp of plan.companions) {
          const compRecord = installedById.get(comp.addonId);
          const compCredSchema = compRecord?.manifest?.credentialsSchema;
          let companionCredEnv: Readonly<Record<string, string>> = {};
          if (compCredSchema && compCredSchema.length > 0) {
            const resolved = await this.credentials.resolveEnvForAddon(
              comp.addonId,
              compCredSchema
            );
            if (resolved.missingRequired.length > 0) {
              safeLog(
                this.logger,
                'warn',
                '[ADDONS][COMPANION] Launching companion with missing required credentials',
                () => ({
                  addonId: comp.addonId,
                  missingKeys: resolved.missingRequired,
                })
              );
            }
            companionCredEnv = resolved.env;
          }

          const addonDataDir = await this.ensureAddonDataDir(comp.addonId);

          const mergedEnv: NodeJS.ProcessEnv = {
            ...this.getBaseEnv(),
            ...context.launchParams?.env,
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
            YUMESHELF_HOST_PID: String(this.hostPid),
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
          safeLog(
            this.logger,
            'warn',
            '[ADDONS][LAUNCH_ROLLBACK] Companion stop failed during launch rollback',
            () => ({
              gameKey: context.gameKey,
              gameDir,
              error: stopErr,
            })
          );
        }

        if (prepared) {
          try {
            await this.lifecycleEngine.cleanupSession(gameDir);
          } catch (cleanupErr) {
            safeLog(
              this.logger,
              'warn',
              '[ADDONS][LAUNCH_ROLLBACK] Session cleanup failed during launch rollback',
              () => ({
                gameKey: context.gameKey,
                gameDir,
                error: cleanupErr,
              })
            );
          }
        }

        throw launchErr;
      }
    } finally {
      this.launchingGameKeys.delete(context.gameKey);
    }
  }

  public async terminateGameSession(context: GameSessionTerminatedContext): Promise<void> {
    let gameDir = this.activeSessionGameDirs.get(context.gameKey);
    this.activeSessionGameDirs.delete(context.gameKey);

    if (!gameDir) {
      try {
        const gameRecord = await this.gamePort.getGameRecord(context.gameKey);
        if (typeof gameRecord?.folderPath === 'string' && gameRecord.folderPath.trim().length > 0) {
          gameDir = normalizeGameDirPath(gameRecord.folderPath.trim());
        }
      } catch (lookupErr) {
        safeLog(
          this.logger,
          'warn',
          '[ADDONS][SESSION_TERMINATED] Failed resolving game directory',
          () => ({
            gameKey: context.gameKey,
            error: lookupErr,
          })
        );
      }
    }

    let teardownError: unknown;

    try {
      await this.companionSupervisor.stop(context.gameKey);
    } catch (stopErr) {
      teardownError ??= stopErr;
      safeLog(this.logger, 'warn', '[ADDONS][SESSION_TERMINATED] Companion stop failed', () => ({
        gameKey: context.gameKey,
        ...(gameDir ? { gameDir } : {}),
        error: stopErr,
      }));
    }

    if (gameDir) {
      try {
        await this.lifecycleEngine.cleanupSession(gameDir);
      } catch (cleanupErr) {
        teardownError ??= cleanupErr;
        safeLog(this.logger, 'warn', '[ADDONS][SESSION_TERMINATED] Session cleanup failed', () => ({
          gameKey: context.gameKey,
          gameDir,
          error: cleanupErr,
        }));
      }
    }

    if (teardownError !== undefined) {
      throw teardownError;
    }
  }

  public async recoverCrashedSessions(): Promise<void> {
    if (this.signal?.aborted) {
      return;
    }

    try {
      const folderPaths = await this.gamePort.listAllGameFolderPaths();
      const uniqueDirs = new Set<string>();
      for (const folderPath of folderPaths) {
        if (typeof folderPath === 'string' && folderPath.trim().length > 0) {
          uniqueDirs.add(normalizeGameDirPath(folderPath.trim()));
        }
      }

      const dirs = [...uniqueDirs];
      for (let i = 0; i < dirs.length; i += MAX_RECOVERY_CONCURRENCY) {
        if (this.signal?.aborted) {
          break;
        }
        const batch = dirs.slice(i, i + MAX_RECOVERY_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map((dir) => this.lifecycleEngine.recoverCrashedSessions([dir]))
        );
        for (let j = 0; j < results.length; j++) {
          const result = results[j];
          if (result.status === 'rejected') {
            safeLog(
              this.logger,
              'warn',
              '[ADDONS][RECOVERY] Crash recovery failed for game directory',
              () => ({
                folderPath: batch[j],
                error: result.reason,
              })
            );
          }
        }
      }
    } catch (err) {
      safeLog(this.logger, 'warn', '[ADDONS][RECOVERY] Startup crash recovery failed', () => ({
        error: err,
      }));
    }
  }

  public async enqueueTask(params: EnqueueAddonTaskParams): Promise<AddonTaskRecord> {
    this.signal?.throwIfAborted();
    assertValidGameKey(params.gameKey);
    assertValidAddonId(params.addonId);
    if (typeof params.actionId !== 'string' || params.actionId.trim().length === 0) {
      throw new AddonError('TASK_ACTION_NOT_FOUND', 'Invalid or empty task actionId');
    }

    const [installedEnvelope, gameRecord] = await Promise.all([
      this.installedStore.load(),
      this.gamePort.getGameRecord(params.gameKey),
    ]);
    this.signal?.throwIfAborted();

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
    const rawExe = typeof gameRecord.exePath === 'string' ? gameRecord.exePath.trim() : '';
    const gameExe = rawExe.length > 0 ? normalizeGameDirPath(rawExe) : '';
    const rawGameName =
      typeof gameRecord.title === 'string'
        ? gameRecord.title.trim()
        : typeof gameRecord.name === 'string'
          ? gameRecord.name.trim()
          : '';
    const gameName = rawGameName.length > 0 ? rawGameName : undefined;

    const addonDir = record.installDir ?? `${this.normAddonsDir}/${record.id}`;
    const addonDataDir = await this.ensureAddonDataDir(record.id);
    this.signal?.throwIfAborted();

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
      configSchema: record.manifest.configSchema,
    });

    const credSchema = record.manifest.credentialsSchema;
    if (credSchema && credSchema.length > 0) {
      const credStatus = await this.credentials.getStatus(params.addonId, credSchema);
      this.signal?.throwIfAborted();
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
      (this.gamePort.isGameActive(params.gameKey) || this.launchingGameKeys.has(params.gameKey))
    ) {
      throw new AddonError(
        'TASK_GAME_ACTIVE_CONFLICT',
        `Cannot run file-mutating task "${action.label}" while game "${params.gameKey}" is active or launching`,
        { gameKey: params.gameKey, addonId: params.addonId, actionId: params.actionId }
      );
    }

    const taskBaseEnv: NodeJS.ProcessEnv = { ...this.getBaseEnv() };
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
      ...(variant?.runtime !== undefined ? { runtime: variant.runtime } : {}),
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
              const resolved = await this.credentials.resolveEnvForAddon(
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
}
