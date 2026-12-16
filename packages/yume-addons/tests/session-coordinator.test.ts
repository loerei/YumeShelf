import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddonLifecycleEngine,
  AddonSessionCoordinator,
  CompanionSupervisor,
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  MAX_RECOVERY_CONCURRENCY,
  SESSION_FILE_NAME,
  TaskRunnerService,
  isAddonError,
  parseAddonManifest,
  type AddonManifest,
  type AddonSessionCoordinatorOptions,
  type EnqueueAddonTaskParams,
  type GameLaunchAddonResult,
  type GameLaunchContext,
  type GameSessionTerminatedContext,
  type GameVariantProfile,
  type IAddonCredentialReadPort,
  type IAddonSessionGamePort,
  type InstalledAddonRecord,
  type SessionGameRecordView,
} from '../dist/index.js';

/**
 * Compile-time type-contract checks (never invoked at runtime; verified by tsc --noEmit -p tsconfig.test.json).
 */
function _typeContractChecks(
  installedStore: InstalledAddonStore,
  lifecycleEngine: AddonLifecycleEngine,
  companionSupervisor: CompanionSupervisor,
  taskRunner: TaskRunnerService,
  gamePort: IAddonSessionGamePort,
  credentials: IAddonCredentialReadPort,
  taskParams: EnqueueAddonTaskParams,
  variantProfile: GameVariantProfile
): void {
  const validOpts: AddonSessionCoordinatorOptions = {
    addonsDir: '/addons',
    installedStore,
    lifecycleEngine,
    companionSupervisor,
    taskRunner,
    gamePort,
    credentials,
  };
  const excessOpts: AddonSessionCoordinatorOptions = {
    addonsDir: '/addons',
    installedStore,
    lifecycleEngine,
    companionSupervisor,
    taskRunner,
    gamePort,
    credentials,
    // @ts-expect-error excess properties must be rejected on AddonSessionCoordinatorOptions
    unknownExtra: true,
  };
  // @ts-expect-error gamePort is required on AddonSessionCoordinatorOptions
  const missingGamePort: AddonSessionCoordinatorOptions = {
    addonsDir: '/addons',
    installedStore,
    lifecycleEngine,
    companionSupervisor,
    taskRunner,
    credentials,
  };
  // @ts-expect-error credentials is required on AddonSessionCoordinatorOptions
  const missingCredentials: AddonSessionCoordinatorOptions = {
    addonsDir: '/addons',
    installedStore,
    lifecycleEngine,
    companionSupervisor,
    taskRunner,
    gamePort,
  };
  void validOpts;
  void excessOpts;
  void missingGamePort;
  void missingCredentials;
  void taskParams;
  void variantProfile;
}
void _typeContractChecks;

function createMockChildProcess(pid = 4242): ChildProcess & EventEmitter {
  const proc = new EventEmitter() as ChildProcess & EventEmitter;
  Object.defineProperty(proc, 'pid', { value: pid, configurable: true });
  Object.defineProperty(proc, 'stdout', { value: new PassThrough(), configurable: true });
  Object.defineProperty(proc, 'stderr', { value: new PassThrough(), configurable: true });
  Object.defineProperty(proc, 'killed', { value: false, writable: true, configurable: true });
  proc.kill = (() => {
    queueMicrotask(() => {
      proc.emit('exit', 0, null);
      proc.emit('close', 0, null);
    });
    return true;
  }) as ChildProcess['kill'];
  return proc;
}

function makeUnityShimManifest(): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'xunity-shim',
    name: 'XUnity Shim',
    version: '1.0.0',
    description: 'Unity translation shim',
    author: 'YumeShelf',
    category: 'translation',
    strategy: 'shim',
    engineCompatibility: ['Unity'],
    variants: [
      {
        id: 'mono-x64',
        os: ['win32', 'linux', 'darwin'],
        arch: ['x64'],
        engineVariant: 'mono',
        downloadUrl: 'https://cdn.example.com/mono-x64.zip',
        sha256: 'a'.repeat(64),
        shimFiles: ['mono.dll'],
      },
      {
        id: 'il2cpp-x64',
        os: ['win32', 'linux', 'darwin'],
        arch: ['x64'],
        engineVariant: 'il2cpp',
        downloadUrl: 'https://cdn.example.com/il2cpp-x64.zip',
        sha256: 'b'.repeat(64),
        shimFiles: ['il2cpp.dll'],
      },
    ],
  });
}

function makeCompanionManifest(overrides: Record<string, unknown> = {}): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'companion-tool',
    name: 'Companion Tool',
    version: '1.0.0',
    description: 'Companion add-on',
    author: 'YumeShelf',
    category: 'utility',
    strategy: 'companion',
    engineCompatibility: ['HTML'],
    variants: [
      {
        id: 'universal',
        os: ['win32', 'linux', 'darwin'],
        arch: ['x64', 'arm64', 'x86'],
        downloadUrl: 'https://cdn.example.com/companion.zip',
        sha256: 'c'.repeat(64),
        entryPoint: 'companion.sh',
        args: ['--run'],
      },
    ],
    ...overrides,
  });
}

function makeTaskManifest(overrides: Record<string, unknown> = {}): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'translator-task',
    name: 'Translator Task',
    version: '1.0.0',
    description: 'Runs offline translation task',
    author: 'YumeShelf',
    category: 'translation',
    strategy: 'task',
    engineCompatibility: ['RPGM'],
    credentialsSchema: [
      {
        key: 'apiKey',
        label: 'API Key',
        envVar: 'TRANSLATOR_API_KEY',
        required: true,
      },
    ],
    actions: [
      {
        id: 'translate',
        label: 'Translate Game',
        argsTemplate: ['--dir', '{{gameDir}}', '--data', '{{addonDataDir}}'],
        mutatesGameFiles: true,
      },
    ],
    variants: [
      {
        id: 'universal',
        os: ['win32', 'linux', 'darwin'],
        arch: ['x64', 'arm64', 'x86'],
        downloadUrl: 'https://cdn.example.com/task.zip',
        sha256: 'd'.repeat(64),
        entryPoint: 'run.sh',
      },
    ],
    ...overrides,
  });
}

function makeInstalledRecord(
  addonsDir: string,
  manifest: AddonManifest,
  extra: Partial<InstalledAddonRecord> = {}
): InstalledAddonRecord {
  const norm = addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
  return {
    id: manifest.id,
    version: manifest.version,
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    installDir: `${norm}/${manifest.id}`,
    manifest,
    ...extra,
  };
}

describe('AddonSessionCoordinator (in-memory headless)', () => {
  it('resolves per-game Unity/arch variants via inspectExecutable and falls back to stored engine profile on inspection error', async () => {
    const fs = new InMemoryAddonFileSystem();
    const addonsDir = '/addons';
    const gameDir = '/games/unity-demo';
    const manifest = makeUnityShimManifest();
    const record = makeInstalledRecord(addonsDir, manifest);

    await fs.mkdir(`${record.installDir}`, { recursive: true });
    await fs.writeFile(`${record.installDir}/mono.dll`, 'mono-payload');
    await fs.writeFile(`${record.installDir}/il2cpp.dll`, 'il2cpp-payload');
    await fs.mkdir(gameDir, { recursive: true });

    const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
    await installedStore.upsert(record);

    const lifecycleEngine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    const companionSupervisor = new CompanionSupervisor({ fs });
    const taskRunner = new TaskRunnerService({ fs, targetPlatform: 'linux' });

    const gameRecord: SessionGameRecordView = {
      folderPath: gameDir,
      exePath: `${gameDir}/Game.x86_64`,
      engine: 'Unity (Mono x64)',
      addons: [{ addonId: 'xunity-shim', enabled: true }],
    };

    const gamePort: IAddonSessionGamePort = {
      getGameRecord: async () => gameRecord,
      listAllGameFolderPaths: async () => [gameDir],
      isGameActive: () => false,
    };
    const credentials: IAddonCredentialReadPort = {
      getStatus: async () => ({ configured: {} }),
      resolveEnvForAddon: async () => ({ env: {}, secretValues: [], missingRequired: [] }),
    };

    // 1. inspectExecutable selects il2cpp-x64
    const coordinator = new AddonSessionCoordinator({
      addonsDir,
      fs,
      installedStore,
      lifecycleEngine,
      companionSupervisor,
      taskRunner,
      gamePort,
      credentials,
      targetPlatform: 'linux',
      targetArch: 'x64',
      inspectExecutable: async () => ({ variant: 'il2cpp', arch: 'x64' }),
    });

    const launchRes: GameLaunchAddonResult | undefined = await coordinator.prepareGameLaunch({
      gameKey: 'unity-1',
      exePath: `${gameDir}/Game.x86_64`,
    });
    assert.ok(launchRes);
    assert.equal(await fs.exists(`${gameDir}/il2cpp.dll`), true);
    assert.equal(await fs.exists(`${gameDir}/mono.dll`), false);

    const termCtx: GameSessionTerminatedContext = { gameKey: 'unity-1' };
    await coordinator.terminateGameSession(termCtx);
    assert.equal(await fs.exists(`${gameDir}/il2cpp.dll`), false);

    // 2. inspectExecutable throws -> falls back to stored engine profile ('Unity (Mono x64)')
    const fallbackCoordinator = new AddonSessionCoordinator({
      addonsDir,
      fs,
      installedStore,
      lifecycleEngine,
      companionSupervisor,
      taskRunner,
      gamePort,
      credentials,
      targetPlatform: 'linux',
      targetArch: 'x64',
      inspectExecutable: async () => {
        throw new Error('pe inspection failed');
      },
    });

    await fallbackCoordinator.prepareGameLaunch({
      gameKey: 'unity-1',
      exePath: `${gameDir}/Game.x86_64`,
    });
    assert.equal(await fs.exists(`${gameDir}/mono.dll`), true);
    await fallbackCoordinator.terminateGameSession({ gameKey: 'unity-1' });
  });

  it('resolves missing folderPath fallback via dirnameCrossPlatform for both Windows drive and UNC exePath values', async () => {
    const cases = [
      {
        exePath: 'C:\\Games\\Demo\\Game.exe',
        expectedDir: 'C:\\Games\\Demo',
        platform: 'win32' as const,
      },
      {
        exePath: '\\\\server\\share\\Demo\\Game.exe',
        expectedDir: '\\\\server\\share\\Demo',
        platform: 'darwin' as const,
      },
    ];

    for (const { exePath, expectedDir, platform } of cases) {
      const fs = new InMemoryAddonFileSystem();
      const addonsDir = '/addons';
      const manifest = makeCompanionManifest();
      const record = makeInstalledRecord(addonsDir, manifest);
      await fs.mkdir(`${record.installDir}`, { recursive: true });
      await fs.writeFile(`${record.installDir}/companion.sh`, '#!/bin/sh\n');
      await fs.mkdir(expectedDir, { recursive: true });

      const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
      await installedStore.upsert(record);

      let capturedGameDir: string | undefined;
      let spawnedComp: (ChildProcess & EventEmitter) | undefined;
      const lifecycleEngine = new AddonLifecycleEngine(fs, { targetPlatform: platform });
      const companionSupervisor = new CompanionSupervisor({
        fs,
        spawnFn: (_cmd, _args, opts) => {
          capturedGameDir = opts.env?.YUMESHELF_GAME_DIR;
          spawnedComp = createMockChildProcess(1001);
          return spawnedComp;
        },
        killTreeFn: async () => {
          spawnedComp?.emit('close', 0, null);
        },
      });
      const taskRunner = new TaskRunnerService({ fs, targetPlatform: platform });

      const gamePort: IAddonSessionGamePort = {
        getGameRecord: async () => ({
          // folderPath intentionally omitted to test exePath dirnameCrossPlatform fallback
          exePath,
          addons: [{ addonId: 'companion-tool', enabled: true }],
        }),
        listAllGameFolderPaths: async () => [],
        isGameActive: () => false,
      };
      const credentials: IAddonCredentialReadPort = {
        getStatus: async () => ({ configured: {} }),
        resolveEnvForAddon: async () => ({ env: {}, secretValues: [], missingRequired: [] }),
      };

      const coordinator = new AddonSessionCoordinator({
        addonsDir,
        fs,
        installedStore,
        lifecycleEngine,
        companionSupervisor,
        taskRunner,
        gamePort,
        credentials,
        targetPlatform: platform,
      });

      const launchCtx: GameLaunchContext = {
        gameKey: 'missing-folder-game',
        exePath,
      };
      await coordinator.prepareGameLaunch(launchCtx);
      assert.equal(capturedGameDir, expectedDir);
      await coordinator.terminateGameSession({ gameKey: 'missing-folder-game' });
    }
  });

  it('strips mixed-case colliding YUMESHELF_* keys from getBaseEnv in companion and task envs without touching process.env', async () => {
    const fs = new InMemoryAddonFileSystem();
    const addonsDir = '/addons';
    const gameDir = '/games/env-test';
    await fs.mkdir(gameDir, { recursive: true });
    await fs.mkdir('/ext', { recursive: true });
    await fs.writeFile('/ext/companion.exe', 'MZ');
    await fs.writeFile('/ext/translator.exe', 'MZ');

    const compManifest = makeCompanionManifest({
      externalExecutable: {
        label: 'Companion Binary',
        allowedFileNames: ['companion.exe'],
      },
    });
    const compRecord = makeInstalledRecord(addonsDir, compManifest, {
      externalExecutablePath: '/ext/companion.exe',
    });
    const taskManifest = makeTaskManifest({
      externalExecutable: {
        label: 'Translator Binary',
        allowedFileNames: ['translator.exe'],
      },
    });
    const taskRecord = makeInstalledRecord(addonsDir, taskManifest, {
      externalExecutablePath: '/ext/translator.exe',
    });

    await fs.mkdir(`${compRecord.installDir}`, { recursive: true });
    await fs.writeFile(`${compRecord.installDir}/companion.sh`, '#!/bin/sh\n');
    await fs.mkdir(`${taskRecord.installDir}`, { recursive: true });
    await fs.writeFile(`${taskRecord.installDir}/run.sh`, '#!/bin/sh\n');

    const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
    await installedStore.upsert(compRecord);
    await installedStore.upsert(taskRecord);

    const processEnvBefore = { ...process.env };
    const injectedBaseEnv: Readonly<Record<string, string | undefined>> = {
      SAFE_VAR: 'keep-me',
      yumeshelf_host_pid: '99999',
      yumeshelf_addon_data_dir: '/evil/data',
      yumeshelf_external_exe: '/evil/exe',
    };

    let capturedCompanionEnv: NodeJS.ProcessEnv | undefined;
    let capturedTaskEnv: NodeJS.ProcessEnv | undefined;
    let spawnedEnvComp: (ChildProcess & EventEmitter) | undefined;

    const lifecycleEngine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    const companionSupervisor = new CompanionSupervisor({
      fs,
      spawnFn: (_cmd, _args, opts) => {
        capturedCompanionEnv = { ...opts.env };
        spawnedEnvComp = createMockChildProcess(2001);
        return spawnedEnvComp;
      },
      killTreeFn: async () => {
        spawnedEnvComp?.emit('close', 0, null);
      },
    });

    const taskRunner = new TaskRunnerService({
      fs,
      targetPlatform: 'linux',
      spawnFn: (_cmd, _args, opts) => {
        capturedTaskEnv = { ...opts.env };
        const proc = createMockChildProcess(3001);
        queueMicrotask(() => proc.emit('close', 0, null));
        return proc;
      },
      killTreeFn: async () => {},
    });

    const gamePort: IAddonSessionGamePort = {
      getGameRecord: async () => ({
        folderPath: gameDir,
        exePath: `${gameDir}/game.bin`,
        title: 'Env Game',
        addons: [{ addonId: 'companion-tool', enabled: true }],
      }),
      listAllGameFolderPaths: async () => [gameDir],
      isGameActive: () => false,
    };
    const credentials: IAddonCredentialReadPort = {
      getStatus: async () => ({ configured: { apiKey: true } }),
      resolveEnvForAddon: async () => ({
        env: {
          TRANSLATOR_API_KEY: 'secret-token-1234',
          yumeshelf_addon_data_dir: '/cred-evil',
        },
        secretValues: ['secret-token-1234'],
        missingRequired: [],
      }),
    };

    const coordinator = new AddonSessionCoordinator({
      addonsDir,
      fs,
      installedStore,
      lifecycleEngine,
      companionSupervisor,
      taskRunner,
      gamePort,
      credentials,
      targetPlatform: 'linux',
      getBaseEnv: () => injectedBaseEnv,
      hostPid: 7777,
    });

    // (a) Companion env
    await coordinator.prepareGameLaunch({
      gameKey: 'env-game',
      exePath: `${gameDir}/game.bin`,
    });
    assert.ok(capturedCompanionEnv);
    assert.equal(capturedCompanionEnv.SAFE_VAR, 'keep-me');
    assert.equal('yumeshelf_host_pid' in capturedCompanionEnv, false);
    assert.equal('yumeshelf_addon_data_dir' in capturedCompanionEnv, false);
    assert.equal('yumeshelf_external_exe' in capturedCompanionEnv, false);
    assert.equal(capturedCompanionEnv.YUMESHELF_HOST_PID, '7777');
    assert.equal(capturedCompanionEnv.YUMESHELF_ADDON_DATA_DIR, '/addon-data/companion-tool');
    assert.equal(capturedCompanionEnv.YUMESHELF_EXTERNAL_EXE, '/ext/companion.exe');
    await coordinator.terminateGameSession({ gameKey: 'env-game' });

    // (b) Task env (strips colliding keys, does NOT emit YUMESHELF_HOST_PID)
    await coordinator.enqueueTask({
      gameKey: 'env-game',
      addonId: 'translator-task',
      actionId: 'translate',
    });
    // Wait for async spawn inside TaskRunnerService
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.ok(capturedTaskEnv);
    assert.equal(capturedTaskEnv.SAFE_VAR, 'keep-me');
    assert.equal('yumeshelf_addon_data_dir' in capturedTaskEnv, false);
    assert.equal('yumeshelf_external_exe' in capturedTaskEnv, false);
    assert.equal(capturedTaskEnv.YUMESHELF_ADDON_DATA_DIR, '/addon-data/translator-task');
    assert.equal(capturedTaskEnv.YUMESHELF_EXTERNAL_EXE, '/ext/translator.exe');
    assert.equal(capturedTaskEnv.TRANSLATOR_API_KEY, 'secret-token-1234');
    assert.equal('YUMESHELF_HOST_PID' in capturedTaskEnv, false);

    assert.deepEqual({ ...process.env }, processEnvBefore);
  });

  it('rolls back shims and companions on launch failure, batches recoverCrashedSessions, and enforces task/launch mutual exclusion and credentials', async () => {
    const fs = new InMemoryAddonFileSystem();
    const addonsDir = '/addons';
    const gameDir = '/games/rollback-game';
    await fs.mkdir(gameDir, { recursive: true });

    const compManifest = makeCompanionManifest();
    const compRecord = makeInstalledRecord(addonsDir, compManifest);
    await fs.mkdir(`${compRecord.installDir}`, { recursive: true });
    await fs.writeFile(`${compRecord.installDir}/companion.sh`, '#!/bin/sh\n');

    const taskManifest = makeTaskManifest();
    const taskRecord = makeInstalledRecord(addonsDir, taskManifest);
    await fs.mkdir(`${taskRecord.installDir}`, { recursive: true });
    await fs.writeFile(`${taskRecord.installDir}/run.sh`, '#!/bin/sh\n');

    const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
    await installedStore.upsert(compRecord);
    await installedStore.upsert(taskRecord);

    const lifecycleEngine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    let stopCalls = 0;
    const companionSupervisor = new CompanionSupervisor({
      fs,
      spawnFn: () => {
        throw new Error('companion spawn exploded');
      },
      killTreeFn: async () => {},
    });
    const origStop = companionSupervisor.stop.bind(companionSupervisor);
    companionSupervisor.stop = async (gk: string) => {
      stopCalls += 1;
      return origStop(gk);
    };

    let runningChild: (ChildProcess & EventEmitter) | undefined;
    const taskRunner = new TaskRunnerService({
      fs,
      targetPlatform: 'linux',
      spawnFn: () => {
        runningChild = createMockChildProcess(5001);
        return runningChild;
      },
      killTreeFn: async () => {
        runningChild?.emit('close', 1, null);
      },
    });

    let gameActive = false;
    let hasApiKey = false;
    const recoveryDirs = Array.from({ length: MAX_RECOVERY_CONCURRENCY + 4 }, (_, i) => `/rec/g${i}`);
    for (const d of recoveryDirs) {
      await fs.mkdir(d, { recursive: true });
      await fs.writeFile(
        `${d}/${SESSION_FILE_NAME}`,
        JSON.stringify({ schemaVersion: 1, deployedFiles: [], backups: [] })
      );
    }

    const gamePort: IAddonSessionGamePort = {
      getGameRecord: async () => ({
        folderPath: gameDir,
        exePath: `${gameDir}/game.bin`,
        addons: [{ addonId: 'companion-tool', enabled: true }],
      }),
      listAllGameFolderPaths: async () => [...recoveryDirs, recoveryDirs[0]],
      isGameActive: () => gameActive,
    };
    const credentials: IAddonCredentialReadPort = {
      getStatus: async () => ({ configured: { apiKey: hasApiKey } }),
      resolveEnvForAddon: async () => {
        const env: Record<string, string> = hasApiKey
          ? { TRANSLATOR_API_KEY: 'valid-key-999' }
          : {};
        return {
          env,
          secretValues: hasApiKey ? ['valid-key-999'] : [],
          missingRequired: hasApiKey ? [] : ['apiKey'],
        };
      },
    };

    const coordinator = new AddonSessionCoordinator({
      addonsDir,
      fs,
      installedStore,
      lifecycleEngine,
      companionSupervisor,
      taskRunner,
      gamePort,
      credentials,
      targetPlatform: 'linux',
    });

    // 1. Companion failure triggers rollback (stop + cleanupSession)
    await assert.rejects(
      () =>
        coordinator.prepareGameLaunch({
          gameKey: 'rb-game',
          exePath: `${gameDir}/game.bin`,
        }),
      /Failed to spawn companion/
    );
    assert.equal(stopCalls, 1);
    assert.equal(await fs.exists(`${gameDir}/${SESSION_FILE_NAME}`), false);

    // 2. recoverCrashedSessions cleans up all batched directories (> MAX_RECOVERY_CONCURRENCY)
    assert.equal(MAX_RECOVERY_CONCURRENCY, 16);
    await coordinator.recoverCrashedSessions();
    for (const d of recoveryDirs) {
      assert.equal(await fs.exists(`${d}/${SESSION_FILE_NAME}`), false);
    }

    // 3. CREDENTIAL_MISSING check before enqueue
    await assert.rejects(
      () =>
        coordinator.enqueueTask({
          gameKey: 'rb-game',
          addonId: 'translator-task',
          actionId: 'translate',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_MISSING'
    );

    // 4. TASK_GAME_ACTIVE_CONFLICT when game is active
    hasApiKey = true;
    gameActive = true;
    await assert.rejects(
      () =>
        coordinator.enqueueTask({
          gameKey: 'rb-game',
          addonId: 'translator-task',
          actionId: 'translate',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_GAME_ACTIVE_CONFLICT'
    );

    // 5. Enqueue blocking task -> GAME_LAUNCH_TASK_CONFLICT blocks prepareGameLaunch
    gameActive = false;
    await coordinator.enqueueTask({
      gameKey: 'rb-game',
      addonId: 'translator-task',
      actionId: 'translate',
    });
    await assert.rejects(
      () =>
        coordinator.prepareGameLaunch({
          gameKey: 'rb-game',
          exePath: `${gameDir}/game.bin`,
        }),
      (err: unknown) => isAddonError(err) && err.code === 'GAME_LAUNCH_TASK_CONFLICT'
    );
    await taskRunner.dispose();
  });

  it('rejects enqueueTask with exact signal.reason when pre-aborted and skips recoverCrashedSessions before calling gamePort', async () => {
    const fs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/addons/installed.json', fs);
    const lifecycleEngine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    const companionSupervisor = new CompanionSupervisor({ fs });
    const taskRunner = new TaskRunnerService({ fs, targetPlatform: 'linux' });

    const abortErr = new Error('AddonHostService disposed');
    abortErr.name = 'AbortError';
    const controller = new AbortController();
    controller.abort(abortErr);

    let listFoldersCalls = 0;
    const gamePort: IAddonSessionGamePort = {
      getGameRecord: async () => null,
      listAllGameFolderPaths: async () => {
        listFoldersCalls += 1;
        return ['/games/a'];
      },
      isGameActive: () => false,
    };
    const credentials: IAddonCredentialReadPort = {
      getStatus: async () => ({ configured: {} }),
      resolveEnvForAddon: async () => ({ env: {}, secretValues: [], missingRequired: [] }),
    };

    const coordinator = new AddonSessionCoordinator({
      addonsDir: '/addons',
      fs,
      installedStore,
      lifecycleEngine,
      companionSupervisor,
      taskRunner,
      gamePort,
      credentials,
      signal: controller.signal,
    });

    await assert.rejects(
      () =>
        coordinator.enqueueTask({
          gameKey: 'g1',
          addonId: 'translator-task',
          actionId: 'translate',
        }),
      (err: unknown) => err === abortErr
    );

    await coordinator.recoverCrashedSessions();
    assert.equal(listFoldersCalls, 0);
  });

  it('forwards variant.runtime: "node" and configSchema defaults/optional pruning through enqueueTask to a real TaskRunnerService', async () => {
    const fs = new InMemoryAddonFileSystem();
    const addonsDir = '/addons';
    const gameDir = '/games/rpgm-demo';
    await fs.mkdir(gameDir, { recursive: true });

    const manifest = makeTaskManifest({
      id: 'node-pretranslator',
      name: 'Node Pre-Translator',
      credentialsSchema: undefined,
      configSchema: [
        { key: 'gameDir', type: 'string', label: 'Game Dir', default: '/schema/game' },
        { key: 'targetLang', type: 'string', label: 'Target Lang', default: 'ja', required: false },
        { key: 'model', type: 'string', label: 'Model', default: 'gpt-4o-mini', required: false },
        { key: 'provider', type: 'string', label: 'Provider', default: 'openai', required: false },
        { key: 'glossary', type: 'string', label: 'Glossary', required: false },
      ],
      actions: [
        {
          id: 'translate',
          label: 'Translate',
          argsTemplate: [
            '--dir',
            '{{gameDir}}',
            '--lang',
            '{{targetLang}}',
            '--model',
            '{{model}}',
            '--provider',
            '{{provider}}',
            '--glossary',
            '{{glossary}}',
          ],
          inputSchema: [
            {
              key: 'targetLang',
              type: 'string',
              label: 'Target Language',
              required: true,
            },
          ],
          mutatesGameFiles: true,
        },
      ],
      variants: [
        {
          id: 'universal-node',
          os: ['win32', 'linux', 'darwin'],
          arch: ['x64', 'arm64', 'x86'],
          downloadUrl: 'https://cdn.example.com/node-task.zip',
          sha256: 'e'.repeat(64),
          entryPoint: 'dist/cli.mjs',
          runtime: 'node',
        },
      ],
    });

    const record = makeInstalledRecord(addonsDir, manifest);
    await fs.mkdir(`${record.installDir}/dist`, { recursive: true });
    await fs.writeFile(`${record.installDir}/dist/cli.mjs`, 'console.log("ok");\n');

    const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
    await installedStore.upsert(record);

    const spawned: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const taskRunner = new TaskRunnerService({
      fs,
      targetPlatform: 'linux',
      nodeExecutablePath: '/runtime/embedded-node',
      spawnFn: (command, args, opts) => {
        spawned.push({ command, args, env: opts.env });
        const proc = createMockChildProcess(8800);
        queueMicrotask(() => {
          Object.defineProperty(proc, 'exitCode', { value: 0, configurable: true });
          proc.emit('close', 0, null);
        });
        return proc;
      },
      killTreeFn: async () => {},
    });

    const lifecycleEngine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    const companionSupervisor = new CompanionSupervisor({ fs });

    const gamePort: IAddonSessionGamePort = {
      getGameRecord: async () => ({
        folderPath: gameDir,
        exePath: `${gameDir}/Game.exe`,
        title: 'RPGM Demo',
        addons: [
          {
            addonId: 'node-pretranslator',
            enabled: true,
            settings: {
              targetLang: 'zh',
              model: 'claude-3-5-sonnet',
            },
          },
        ],
      }),
      listAllGameFolderPaths: async () => [gameDir],
      isGameActive: () => false,
    };
    const credentials: IAddonCredentialReadPort = {
      getStatus: async () => ({ configured: {} }),
      resolveEnvForAddon: async () => ({ env: {}, secretValues: [], missingRequired: [] }),
    };

    const coordinator = new AddonSessionCoordinator({
      addonsDir,
      fs,
      installedStore,
      lifecycleEngine,
      companionSupervisor,
      taskRunner,
      gamePort,
      credentials,
      targetPlatform: 'linux',
      getBaseEnv: () => ({
        SAFE_ENV: 'present',
        Node_Options: '--require /evil.js',
      }),
    });

    try {
      // inputSchema required: true must NOT be bypassed by optional configSchema key
      await assert.rejects(
        () =>
          coordinator.enqueueTask({
            gameKey: 'rpgm-1',
            addonId: 'node-pretranslator',
            actionId: 'translate',
            inputs: {},
          }),
        (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
      );

      let resolveTerminal!: (status: string) => void;
      const terminalPromise = new Promise<string>((resolve) => {
        resolveTerminal = resolve;
      });
      const unsub = taskRunner.onTaskEvent((ev) => {
        if (
          ev.task.status === 'completed' ||
          ev.task.status === 'failed' ||
          ev.task.status === 'cancelled'
        ) {
          resolveTerminal(ev.task.status);
        }
      });

      try {
        await coordinator.enqueueTask({
          gameKey: 'rpgm-1',
          addonId: 'node-pretranslator',
          actionId: 'translate',
          inputs: { targetLang: 'en' },
        });
        const terminalStatus = await terminalPromise;
        assert.equal(terminalStatus, 'completed');
      } finally {
        unsub();
      }

      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].command, '/runtime/embedded-node');
      assert.deepEqual(spawned[0].args, [
        '/addons/node-pretranslator/dist/cli.mjs',
        '--dir',
        '/games/rpgm-demo',
        '--lang',
        'en',
        '--model',
        'claude-3-5-sonnet',
        '--provider',
        'openai',
      ]);
      assert.equal(spawned[0].env?.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(spawned[0].env?.SAFE_ENV, 'present');
      assert.equal(
        Object.keys(spawned[0].env ?? {}).some((k) => k.toUpperCase() === 'NODE_OPTIONS'),
        false
      );
    } finally {
      await taskRunner.dispose();
    }
  });
});
