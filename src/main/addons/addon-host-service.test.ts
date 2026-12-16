import type { ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AddonLifecycleEngine,
  BACKUP_FILE_SUFFIX,
  CompanionSupervisor,
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  SENT_REQUESTS_SCHEMA_VERSION,
  SESSION_FILE_NAME,
  SSRFValidator,
  SentRequestsStore,
  TaskRunnerService,
  ZipExtractor,
  isAddonError,
  parseAddonManifest,
  type AddonManifest,
  type AddonTaskRecord,
  type GameAddonConfig,
  type TaskSpawnFn,
} from '@yumeshelf/addons';
import type { SessionLifecycleHook } from '../playtime-session-manager';
import {
  AddonHostService,
  MAX_ADDON_DOC_BYTES,
  createSanitizedAddonLogger,
  type AddonHostServiceOptions,
} from './addon-host-service';
import { AddonCredentialVault } from './addon-credential-vault';

interface ZipSpecEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly method?: 0 | 8;
}

function buildZipBuffer(entries: readonly ZipSpecEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const isDir = entry.name.endsWith('/');
    const method = isDir ? 0 : (entry.method ?? 0);
    const rawData = isDir ? Buffer.alloc(0) : entry.data;
    const payload = method === 8 ? zlib.deflateRawSync(rawData) : rawData;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePublicSsrfValidator(): SSRFValidator {
  return new SSRFValidator({ dnsResolver: async () => ['93.184.216.34'] });
}

function makeShimManifest(
  zipBuf: Buffer,
  overrides: Record<string, unknown> = {}
): AddonManifest {
  const id = typeof overrides.id === 'string' ? overrides.id : 'sample-shim';
  const version = typeof overrides.version === 'string' ? overrides.version : '1.0.0';
  return parseAddonManifest({
    manifestVersion: 1,
    id,
    name: `Sample ${id}`,
    version,
    author: 'YumeShelf',
    description: 'Sample shim add-on',
    engineCompatibility: ['RPGM'],
    category: 'utility',
    strategy: 'shim',
    variants: [
      {
        id: 'default',
        downloadUrl: `https://addons.example.com/${id}-${version}.zip`,
        sha256: sha256Hex(zipBuf),
        shimFiles: ['shim.dll'],
      },
    ],
    ...overrides,
  });
}

function createFakeChildProcess(pid: number): ChildProcess & EventEmitter {
  const emitter = new EventEmitter() as ChildProcess & EventEmitter;
  Object.assign(emitter, {
    pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: vi.fn(() => true),
  });
  return emitter;
}

function createMemoryHarness(overrides: Partial<AddonHostServiceOptions> & {
  initialGames?: Record<string, any>;
  initialArchivedGames?: Record<string, any>;
} = {}) {
  const memFs = (overrides.fs as InMemoryAddonFileSystem | undefined) ?? new InMemoryAddonFileSystem();
  let nowMs = 1_700_000_000_000;
  const games: Record<string, any> = { ...(overrides.initialGames ?? {}) };
  const archivedGames: Record<string, any> = { ...(overrides.initialArchivedGames ?? {}) };
  const activeGames = new Set<string>();
  const hooks: SessionLifecycleHook[] = [];

  const libraryState: AddonHostServiceOptions['libraryState'] = overrides.libraryState ?? {
    loadDB: vi.fn(async () => ({
      schemaVersion: 3,
      config: {} as any,
      games,
      archivedGames,
      committedSessionIds: [],
    })),
    getGameRecord: vi.fn(async (gameKey: string) => games[gameKey] ?? null),
    pruneAddonFromAllGames: vi.fn(async (addonId: string) => {
      let pruned = 0;
      for (const bucket of [games, archivedGames]) {
        for (const rec of Object.values(bucket)) {
          if (Array.isArray(rec?.addons)) {
            const before = rec.addons.length;
            rec.addons = rec.addons.filter((a: GameAddonConfig) => a.addonId !== addonId);
            if (rec.addons.length !== before) {
              pruned++;
            }
            if (rec.addons.length === 0) {
              delete rec.addons;
            }
          }
        }
      }
      return pruned;
    }),
    setGameAddonConfig: vi.fn(async (gameKey: string, config: GameAddonConfig) => {
      const rec = games[gameKey];
      if (!rec) {
        throw new Error(`Game not found: ${gameKey}`);
      }
      const existing: GameAddonConfig[] = Array.isArray(rec.addons) ? [...rec.addons] : [];
      const idx = existing.findIndex((e) => e.addonId === config.addonId);
      if (idx >= 0) {
        existing[idx] = config;
      } else {
        existing.push(config);
      }
      rec.addons = existing;
      return [...existing];
    }),
    removeGameAddonConfig: vi.fn(async (gameKey: string, addonId: string) => {
      const rec = games[gameKey];
      if (!rec) {
        throw new Error(`Game not found: ${gameKey}`);
      }
      const next = (Array.isArray(rec.addons) ? rec.addons : []).filter(
        (e: GameAddonConfig) => e.addonId !== addonId
      );
      if (next.length > 0) {
        rec.addons = next;
      } else {
        delete rec.addons;
      }
      return [...next];
    }),
  };

  const playtimeSessionManager: AddonHostServiceOptions['playtimeSessionManager'] =
    overrides.playtimeSessionManager ?? {
      registerSessionLifecycleHook: vi.fn((hook: SessionLifecycleHook) => {
        hooks.push(hook);
        return () => {
          const idx = hooks.indexOf(hook);
          if (idx >= 0) {
            hooks.splice(idx, 1);
          }
        };
      }),
      isGameActive: vi.fn((gameKey: string) => activeGames.has(gameKey)),
    };

  const sentRequestsStore =
    overrides.sentRequestsStore ??
    new SentRequestsStore({
      filePath: '/addons/sent-requests.json',
      fs: memFs,
      nowFn: overrides.nowFn ?? (() => nowMs),
    });

  const service = new AddonHostService({
    addonsDir: '/addons',
    appVersion: '2.10.0',
    fs: memFs,
    ssrfValidator: makePublicSsrfValidator(),
    nowFn: () => nowMs,
    targetPlatform: 'win32',
    targetArch: 'x64',
    ...overrides,
    libraryState,
    playtimeSessionManager,
    sentRequestsStore,
  });

  return {
    service,
    memFs,
    games,
    archivedGames,
    activeGames,
    hooks,
    libraryState,
    playtimeSessionManager,
    sentRequestsStore,
    setNow: (next: number) => {
      nowMs = next;
    },
  };
}

describe('createSanitizedAddonLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports partial AddonLogger sinks without throwing, scrubs home paths, handles cycles, and redacts mixed-case sensitive keys', () => {
    const warnSpy = vi.fn();
    const logger = createSanitizedAddonLogger({ warn: warnSpy });

    expect(() => logger.debug('debug msg')).not.toThrow();
    expect(() => logger.info('info msg')).not.toThrow();
    expect(() => logger.error('error msg')).not.toThrow();

    const cyclic: Record<string, unknown> = {
      Authorization: 'Bearer super-secret',
      UsedPassword: 'pw1',
      ApiKey: 'key-123',
      Cookie: 'sid=abc',
      Credential: 'cred-xyz',
      es3Password: 'es3',
      safePath: 'C:\\Users\\alice\\AppData\\Roaming\\YumeShelf',
    };
    cyclic.self = cyclic;

    const nestedCause = new Error('Root cause at /home/alice/.local/share/yumeshelf');
    const topErr = new Error('Outer failure at C:\\Users\\alice\\Games\\Demo', {
      cause: nestedCause,
    });
    cyclic.err = topErr;

    logger.warn('Failed reading C:\\Users\\alice\\secret.json', cyclic);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [msg, meta] = warnSpy.mock.calls[0];
    expect(msg).toBe('Failed reading <USER_DIR>\\secret.json');
    expect(meta).toMatchObject({
      Authorization: '[REDACTED]',
      UsedPassword: '[REDACTED]',
      ApiKey: '[REDACTED]',
      Cookie: '[REDACTED]',
      Credential: '[REDACTED]',
      es3Password: '[REDACTED]',
      safePath: '<USER_DIR>\\AppData\\Roaming\\YumeShelf',
      self: '[Circular]',
    });
    expect(JSON.stringify(meta.err)).not.toContain('alice');
    expect(JSON.stringify(meta.err)).toContain('<USER_DIR>');
  });
});

describe('AddonHostService', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('recovers crashed sessions on startup with <= 16 concurrency, deduplicates paths, scrubs <USER_DIR>, and isolates per-directory errors', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const warnSpy = vi.fn();
    const initialGames: Record<string, any> = {};
    const initialArchivedGames: Record<string, any> = {};

    // Create 22 distinct directories + duplicate unnormalized entries + 1 failing corrupt directory
    for (let i = 1; i <= 20; i++) {
      const dir = `/games/title-${i}`;
      await memFs.mkdir(dir, { recursive: true });
      initialGames[`g-${i}`] = { folderPath: `${dir}/` };
    }
    // Duplicate of title-1 via relative segment
    initialGames['g-1-dup'] = { folderPath: '  /games/sub/../title-1  ' };

    // Archived game with crashed session + .yumeshelf-bak that must be restored
    const crashedDir = '/home/alice/games/crashed-rpg';
    await memFs.mkdir(crashedDir, { recursive: true });
    await memFs.writeFile(`${crashedDir}/orig.dll${BACKUP_FILE_SUFFIX}`, 'original-binary');
    await memFs.writeFile(`${crashedDir}/orig.dll`, 'shim-binary');
    await memFs.writeFile(`${crashedDir}/extra-shim.dll`, 'extra');
    await memFs.writeFile(
      `${crashedDir}/${SESSION_FILE_NAME}`,
      JSON.stringify({
        schemaVersion: 1,
        status: 'active',
        deployedFiles: [`${crashedDir}/orig.dll`, `${crashedDir}/extra-shim.dll`],
        backedUpFiles: [`${crashedDir}/orig.dll`],
        createdDirs: [],
      })
    );
    initialArchivedGames['arch-1'] = { folderPath: crashedDir };

    // Failing directory (unsupported session schemaVersion: 99 causes recoverCrashedSessions to reject)
    const failingDir = 'C:\\Users\\alice\\Games\\CorruptFutureGame';
    await memFs.mkdir(failingDir, { recursive: true });
    await memFs.writeFile(
      `${failingDir.replace(/\\/g, '/')}/${SESSION_FILE_NAME}`,
      JSON.stringify({
        schemaVersion: 99,
        status: 'active',
        deployedFiles: [],
        backedUpFiles: [],
        createdDirs: [],
      })
    );
    initialGames['g-fail'] = { folderPath: failingDir };

    // Instrument memFs.exists with a deferred gate to measure peak concurrency
    const origExists = memFs.exists.bind(memFs);
    let inFlight = 0;
    let maxInFlight = 0;
    let totalSessionChecks = 0;
    const firstBatchFull = createDeferred<void>();
    const releaseFirstBatch = createDeferred<void>();

    memFs.exists = async (targetPath: string) => {
      if (targetPath.endsWith(SESSION_FILE_NAME)) {
        totalSessionChecks++;
        inFlight++;
        if (inFlight > maxInFlight) {
          maxInFlight = inFlight;
        }
        if (totalSessionChecks === 16) {
          firstBatchFull.resolve();
        }
        if (totalSessionChecks <= 16) {
          await releaseFirstBatch.promise;
        }
        try {
          return await origExists(targetPath);
        } finally {
          inFlight--;
        }
      }
      return origExists(targetPath);
    };

    const { service } = createMemoryHarness({
      fs: memFs,
      initialGames,
      initialArchivedGames,
      logger: { warn: warnSpy },
    });

    const recoveryPromise = service.recoverOnStartup();
    await firstBatchFull.promise;
    // Let microtasks settle to verify no 17th directory started while first 16 are blocked
    await Promise.resolve();
    await Promise.resolve();
    expect(maxInFlight).toBe(16);

    releaseFirstBatch.resolve();
    await recoveryPromise;

    expect(maxInFlight).toBeLessThanOrEqual(16);
    // 20 + 1 (crashedDir) + 1 (failingDir) = 22 unique directories (duplicate skipped)
    expect(totalSessionChecks).toBe(22);

    // Crashed session was restored and cleaned up despite failingDir rejecting
    expect(await memFs.readFile(`${crashedDir}/orig.dll`, 'utf8')).toBe('original-binary');
    expect(await memFs.exists(`${crashedDir}/orig.dll${BACKUP_FILE_SUFFIX}`)).toBe(false);
    expect(await memFs.exists(`${crashedDir}/extra-shim.dll`)).toBe(false);
    expect(await memFs.exists(`${crashedDir}/${SESSION_FILE_NAME}`)).toBe(false);

    // Failing directory warning scrubbed <USER_DIR> without leaking 'alice'
    expect(warnSpy).toHaveBeenCalled();
    const warnJson = JSON.stringify(warnSpy.mock.calls);
    expect(warnJson).toContain('<USER_DIR>');
    expect(warnJson).not.toContain('alice');
  });

  it('executes concurrent/idempotent dispose(), unsubscribes session hooks, and logs sanitized console.error on CompanionSupervisor failure', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const disposeSpy = vi.fn(async () => {
      throw new Error('Supervisor teardown failed at /home/alice/addons');
    });

    const { service, hooks } = createMemoryHarness({
      companionSupervisor: {
        launch: vi.fn(),
        stop: vi.fn(),
        dispose: disposeSpy,
      } as unknown as CompanionSupervisor,
    });

    expect(hooks).toHaveLength(1);

    await Promise.all([service.dispose(), service.dispose(), service.dispose()]);

    expect(hooks).toHaveLength(0);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    const errPayload = JSON.stringify(errSpy.mock.calls);
    expect(errPayload).toContain('[ADDONS][DISPOSE]');
    expect(errPayload).toContain('<USER_DIR>');
    expect(errPayload).not.toContain('alice');
  });

  it('isolates CompanionSupervisor.stop and AddonLifecycleEngine.cleanupSession in both onBeforeLaunch rollback and onSessionTerminated', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const warnSpy = vi.fn();

    const gameDir = '/home/alice/games/composite-test';
    await memFs.mkdir(gameDir, { recursive: true });
    await memFs.writeFile(`${gameDir}/version.dll`, 'original-game-dll');

    await memFs.mkdir('/addons/comp-1', { recursive: true });
    await memFs.writeFile('/addons/comp-1/shim.dll', 'injected-shim');
    await memFs.writeFile('/addons/comp-1/helper1.exe', 'bin1');

    await memFs.mkdir('/addons/comp-2', { recursive: true });
    await memFs.writeFile('/addons/comp-2/helper2.exe', 'bin2');

    const manifest1 = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-1',
      name: 'Composite 1',
      version: '1.0.0',
      author: 'Yume',
      description: 'Shim + companion 1',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'composite',
      launchArgs: ['--addon-one'],
      variants: [
        {
          downloadUrl: 'https://addons.example.com/comp-1.zip',
          sha256: 'a'.repeat(64),
          shimFiles: ['shim.dll'],
          entryPoint: 'helper1.exe',
        },
      ],
    });

    // Also test colliding backup restoration by deploying over version.dll
    const manifestCollide = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-1',
      name: 'Composite 1',
      version: '1.0.0',
      author: 'Yume',
      description: 'Shim + companion 1',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'composite',
      launchArgs: ['--addon-one'],
      variants: [
        {
          downloadUrl: 'https://addons.example.com/comp-1.zip',
          sha256: 'a'.repeat(64),
          shimFiles: ['version.dll'],
          entryPoint: 'helper1.exe',
        },
      ],
    });
    await memFs.writeFile('/addons/comp-1/version.dll', 'shim-version-dll');

    const manifest2 = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-2',
      name: 'Companion 2',
      version: '1.0.0',
      author: 'Yume',
      description: 'Companion 2',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'companion',
      variants: [
        {
          downloadUrl: 'https://addons.example.com/comp-2.zip',
          sha256: 'b'.repeat(64),
          entryPoint: 'helper2.exe',
        },
      ],
    });
    void manifest1;

    let failSecondSpawn = true;
    const spawnedChildren: Array<ChildProcess & EventEmitter> = [];
    const spawnFn = vi.fn((command: string) => {
      if (failSecondSpawn && command.endsWith('helper2.exe')) {
        throw new Error('Spawn failed for helper2 at /home/alice/addons/comp-2/helper2.exe');
      }
      const child = createFakeChildProcess(1000 + spawnedChildren.length);
      spawnedChildren.push(child);
      return child;
    });

    // Synchronously throwing killTreeFn causes CompanionSupervisor.stop() to reject after graceful timeout
    const killTreeFn = vi.fn((pid: number) => {
      throw new Error(`killTree synchronous failure for pid=${pid} in /home/alice/games`);
    });

    const logger = createSanitizedAddonLogger({ warn: warnSpy });
    const lifecycleEngine = new AddonLifecycleEngine(memFs, {
      logger,
      targetPlatform: 'linux',
    });
    const companionSupervisor = new CompanionSupervisor({
      fs: memFs,
      gracefulShutdownTimeoutMs: 5,
      spawnFn,
      killTreeFn,
      logger,
    });

    const { service, hooks } = createMemoryHarness({
      fs: memFs,
      logger: { warn: warnSpy },
      lifecycleEngine,
      companionSupervisor,
      targetPlatform: 'linux',
      initialGames: {
        'game-1': {
          folderPath: gameDir,
          exePath: `${gameDir}/Game.x86_64`,
          addons: [
            { addonId: 'comp-1', enabled: true },
            { addonId: 'comp-2', enabled: true },
          ],
        },
      },
    });

    // Seed installed store with comp-1 and comp-2
    await memFs.mkdir('/addons', { recursive: true });
    await memFs.writeFile(
      '/addons/installed.json',
      JSON.stringify({
        schemaVersion: 1,
        addons: [
          {
            id: 'comp-1',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: false,
            autoUpdate: true,
            installDir: '/addons/comp-1',
            manifest: manifestCollide,
          },
          {
            id: 'comp-2',
            version: '1.0.0',
            installedAt: '2026-01-01T00:01:00.000Z',
            pinned: false,
            autoUpdate: true,
            installDir: '/addons/comp-2',
            manifest: manifest2,
          },
        ],
      })
    );

    const hook = hooks[0];
    expect(hook).toBeDefined();

    // 1. onBeforeLaunch: companion #1 spawns, companion #2 throws, companionSupervisor.stop throws synchronously via killTreeFn,
    // yet cleanupSession STILL restores version.dll from .yumeshelf-bak and removes .yumeshelf-session.json!
    await expect(
      hook.onBeforeLaunch!({
        gameKey: 'game-1',
        exePath: `${gameDir}/Game.x86_64`,
        launchParams: {
          command: `${gameDir}/Game.x86_64`,
          args: [],
          cwd: gameDir,
          env: {},
          runnerMode: 'native',
          targetPlatform: 'linux',
        },
      })
    ).rejects.toThrow(/Failed to spawn companion "comp-2"/);

    expect(killTreeFn).toHaveBeenCalledTimes(1);
    expect(await memFs.readFile(`${gameDir}/version.dll`, 'utf8')).toBe('original-game-dll');
    expect(await memFs.exists(`${gameDir}/version.dll${BACKUP_FILE_SUFFIX}`)).toBe(false);
    expect(await memFs.exists(`${gameDir}/${SESSION_FILE_NAME}`)).toBe(false);

    const rollbackWarnings = JSON.stringify(warnSpy.mock.calls);
    expect(rollbackWarnings).toContain('[ADDONS][LAUNCH_ROLLBACK]');
    expect(rollbackWarnings).toContain('<USER_DIR>');
    expect(rollbackWarnings).not.toContain('alice');

    // 2. Now allow both companions to spawn, then test onSessionTerminated when companionSupervisor.stop rejects
    warnSpy.mockClear();
    failSecondSpawn = false;

    const launchRes = await hook.onBeforeLaunch!({
      gameKey: 'game-1',
      exePath: `${gameDir}/Game.x86_64`,
      launchParams: {
        command: `${gameDir}/Game.x86_64`,
        args: [],
        cwd: gameDir,
        env: {},
        runnerMode: 'native',
        targetPlatform: 'linux',
      },
    });
    expect(launchRes).toEqual({ launchArgs: ['--addon-one'], launchEnv: {} });
    expect(await memFs.readFile(`${gameDir}/version.dll`, 'utf8')).toBe('shim-version-dll');
    expect(await memFs.exists(`${gameDir}/version.dll${BACKUP_FILE_SUFFIX}`)).toBe(true);
    expect(await memFs.exists(`${gameDir}/${SESSION_FILE_NAME}`)).toBe(true);

    await expect(hook.onSessionTerminated!({ gameKey: 'game-1' })).rejects.toThrow(
      /killTree synchronous failure/
    );

    // Even though companionSupervisor.stop threw, cleanupSession still restored version.dll and deleted session journal!
    expect(await memFs.readFile(`${gameDir}/version.dll`, 'utf8')).toBe('original-game-dll');
    expect(await memFs.exists(`${gameDir}/version.dll${BACKUP_FILE_SUFFIX}`)).toBe(false);
    expect(await memFs.exists(`${gameDir}/${SESSION_FILE_NAME}`)).toBe(false);

    const termWarnings = JSON.stringify(warnSpy.mock.calls);
    expect(termWarnings).toContain('[ADDONS][SESSION_TERMINATED]');
    expect(termWarnings).toContain('<USER_DIR>');
    expect(termWarnings).not.toContain('alice');

    void service;
  });

  it('preserves pinned, autoUpdate, and installedAt across manual updates, autoUpdate, and importLocalArchive when nowFn advances', async () => {
    const zipV1 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v1-bin'), method: 8 }]);
    const zipV2 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v2-bin'), method: 8 }]);
    const manifestV1 = makeShimManifest(zipV1, { id: 'fps-unlocker', version: '1.0.0' });
    const manifestV2 = makeShimManifest(zipV2, { id: 'fps-unlocker', version: '2.0.0' });

    const zipV3LocalManifest = parseAddonManifest({
      ...manifestV2,
      version: '3.0.0',
    });
    const zipV3Local = buildZipBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(zipV3LocalManifest)), method: 8 },
      { name: 'shim.dll', data: Buffer.from('v3-local-bin'), method: 8 },
    ]);

    let currentCatalog = [manifestV1];
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('registry.json')) {
        return new Response(JSON.stringify({ addons: currentCatalog }), { status: 200 });
      }
      if (url.includes('1.0.0')) {
        return new Response(new Uint8Array(zipV1), {
          status: 200,
          headers: { 'content-length': String(zipV1.length) },
        });
      }
      if (url.includes('2.0.0')) {
        return new Response(new Uint8Array(zipV2), {
          status: 200,
          headers: { 'content-length': String(zipV2.length) },
        });
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const { service, memFs, setNow } = createMemoryHarness({ fetchFn });

    const t1 = 1_700_000_000_000;
    setNow(t1);
    const installedV1 = await service.install(manifestV1);
    expect(installedV1.installedAt).toBe(new Date(t1).toISOString());
    expect(installedV1.pinned).toBe(false);
    expect(installedV1.autoUpdate).toBe(true);

    await service.setPinned('fps-unlocker', true);

    // Advance clock to t2 and trigger guarded autoUpdate via listCatalog()
    const t2 = t1 + 60_000;
    setNow(t2);
    currentCatalog = [manifestV2];
    await service.listCatalog();

    const afterAutoUpdate = (await service.listInstalled()).find((a) => a.id === 'fps-unlocker')!;
    expect(afterAutoUpdate.version).toBe('2.0.0');
    expect(afterAutoUpdate.pinned).toBe(true);
    expect(afterAutoUpdate.autoUpdate).toBe(true);
    expect(afterAutoUpdate.installedAt).toBe(new Date(t1).toISOString());

    // Disable autoUpdate, advance clock to t3, and import local v3 archive -> preserves pinned=true, autoUpdate=false, installedAt=t1
    await service.setAutoUpdate('fps-unlocker', false);
    const t3 = t2 + 60_000;
    setNow(t3);
    await memFs.mkdir('/tmp', { recursive: true });
    await memFs.writeFile('/tmp/fps-v3.zip', zipV3Local);

    const importedV3 = await service.importLocalArchive('/tmp/fps-v3.zip');
    expect(importedV3.version).toBe('3.0.0');
    expect(importedV3.pinned).toBe(true);
    expect(importedV3.autoUpdate).toBe(false);
    expect(importedV3.installedAt).toBe(new Date(t1).toISOString());

    // Manual update via install() at t4 also preserves pinned=true, autoUpdate=false, installedAt=t1
    const zipV4 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v4-bin') }]);
    const manifestV4 = makeShimManifest(zipV4, {
      id: 'fps-unlocker',
      version: '4.0.0',
    });
    (fetchFn as any).mockImplementationOnce(
      async () => new Response(new Uint8Array(zipV4), { status: 200 })
    );
    setNow(t3 + 60_000);
    const manualV4 = await service.install(manifestV4);
    expect(manualV4.version).toBe('4.0.0');
    expect(manualV4.pinned).toBe(true);
    expect(manualV4.autoUpdate).toBe(false);
    expect(manualV4.installedAt).toBe(new Date(t1).toISOString());
  });

  it('serializes overlapping autoUpdate and uninstall/install per addonId and cleans up settled queue Map entries', async () => {
    const zipV1 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v1') }]);
    const zipV2 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v2') }]);
    const m1 = makeShimManifest(zipV1, { id: 'serial-addon', version: '1.0.0' });
    const m2 = makeShimManifest(zipV2, { id: 'serial-addon', version: '2.0.0' });

    const downloadStarted = createDeferred<void>();
    const releaseDownload = createDeferred<void>();
    const events: string[] = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('registry.json')) {
        return new Response(JSON.stringify({ addons: [m2] }), { status: 200 });
      }
      if (url.includes('1.0.0')) {
        return new Response(new Uint8Array(zipV1), { status: 200 });
      }
      if (url.includes('2.0.0')) {
        events.push('autoUpdate:downloadStart');
        downloadStarted.resolve();
        await releaseDownload.promise;
        events.push('autoUpdate:downloadResume');
        return new Response(new Uint8Array(zipV2), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const { service, games } = createMemoryHarness({
      fetchFn,
      initialGames: {
        'game-a': {
          folderPath: '/games/a',
          addons: [{ addonId: 'serial-addon', enabled: true }],
        },
      },
    });

    await service.install(m1);

    // Start listCatalog() which triggers autoUpdate('serial-addon' -> 2.0.0) and pauses mid-download
    const syncPromise = service.listCatalog();
    await downloadStarted.promise;

    // Queue uninstall('serial-addon') while autoUpdate holds the per-addon lock
    const uninstallPromise = service.uninstall('serial-addon').then(() => {
      events.push('uninstall:done');
    });

    await Promise.resolve();
    expect(events).toEqual(['autoUpdate:downloadStart']);

    releaseDownload.resolve();
    await Promise.all([syncPromise, uninstallPromise]);

    expect(events).toEqual([
      'autoUpdate:downloadStart',
      'autoUpdate:downloadResume',
      'uninstall:done',
    ]);
    expect(await service.listInstalled()).toEqual([]);
    expect(games['game-a'].addons).toBeUndefined();
    expect(service.getPendingAddonQueueCount()).toBe(0);
  });

  it('validates importLocalArchive against missing, malformed, directory, and > 1 MiB manifest.json and cleans up staging dirs', async () => {
    const { service, memFs } = createMemoryHarness();
    await memFs.mkdir('/archives', { recursive: true });
    await memFs.mkdir('/addons', { recursive: true });

    // 1. Missing manifest.json
    await memFs.writeFile(
      '/archives/missing.zip',
      buildZipBuffer([{ name: 'readme.txt', data: Buffer.from('hello') }])
    );
    await expect(service.importLocalArchive('/archives/missing.zip')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // 2. Malformed JSON manifest.json
    await memFs.writeFile(
      '/archives/malformed.zip',
      buildZipBuffer([{ name: 'manifest.json', data: Buffer.from('{bad json') }])
    );
    await expect(service.importLocalArchive('/archives/malformed.zip')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );

    // 3. Directory manifest.json/ -> ARCHIVE_LIMIT_EXCEEDED without calling readFile on manifest.json
    await memFs.writeFile(
      '/archives/dir-manifest.zip',
      buildZipBuffer([{ name: 'manifest.json/', data: Buffer.alloc(0) }])
    );
    const readFileSpy = vi.spyOn(memFs, 'readFile');
    await expect(service.importLocalArchive('/archives/dir-manifest.zip')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    expect(
      readFileSpy.mock.calls.some(([p]) => String(p).endsWith('/manifest.json'))
    ).toBe(false);
    readFileSpy.mockRestore();

    // 4. Oversized (> 1_048_576 bytes) manifest.json -> ARCHIVE_LIMIT_EXCEEDED without calling readFile
    const oversizedBuf = Buffer.alloc(MAX_ADDON_DOC_BYTES + 1, 0x20);
    await memFs.writeFile(
      '/archives/oversized.zip',
      buildZipBuffer([{ name: 'manifest.json', data: oversizedBuf, method: 8 }])
    );
    const readFileSpy2 = vi.spyOn(memFs, 'readFile');
    await expect(service.importLocalArchive('/archives/oversized.zip')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    expect(
      readFileSpy2.mock.calls.some(([p]) => String(p).endsWith('/manifest.json'))
    ).toBe(false);
    readFileSpy2.mockRestore();

    // 5. Valid archive imports cleanly
    const validManifest = {
      manifestVersion: 1,
      id: 'local-tool',
      name: 'Local Tool',
      version: '1.2.3',
      author: 'Tester',
      description: 'Valid local archive',
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'launch-args',
      launchArgs: ['--test'],
    };
    await memFs.writeFile(
      '/archives/valid.zip',
      buildZipBuffer([
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(validManifest)) },
      ])
    );
    const record = await service.importLocalArchive('/archives/valid.zip');
    expect(record.id).toBe('local-tool');
    expect(record.autoUpdate).toBe(false);

    // Ensure all temporary .import_probe_* staging directories were cleaned up
    const remainingEntries = await memFs.readdir('/addons');
    expect(remainingEntries.some((name) => name.startsWith('.import_probe_'))).toBe(false);
  });

  it('aborts in-flight install, importLocalArchive, and getDoc when dispose() is invoked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const zipBuf = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('bin') }]);
    const manifest = makeShimManifest(zipBuf, {
      id: 'abortable-addon',
      readmeUrl: 'https://addons.example.com/README.md',
    });

    const installFetchStarted = createDeferred<void>();
    const docStreamStarted = createDeferred<void>();

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('.zip')) {
        installFetchStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      }
      if (url.endsWith('README.md')) {
        const stream = new ReadableStream<Uint8Array>({
          start() {
            docStreamStarted.resolve();
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const { service, memFs } = createMemoryHarness({ fetchFn });

    // Seed an already-installed addon without local README.md so getDoc hits remote stream
    await memFs.mkdir('/addons/doc-addon', { recursive: true });
    await memFs.writeFile(
      '/addons/installed.json',
      JSON.stringify({
        schemaVersion: 1,
        addons: [
          {
            id: 'doc-addon',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: false,
            autoUpdate: false,
            installDir: '/addons/doc-addon',
            manifest: {
              ...manifest,
              id: 'doc-addon',
              readmeUrl: 'https://addons.example.com/README.md',
            },
          },
        ],
      })
    );

    const inFlightInstall = service.install(manifest);
    const inFlightDoc = service.getDoc('doc-addon', 'readme');

    await Promise.all([installFetchStarted.promise, docStreamStarted.promise]);
    await service.dispose();

    await expect(inFlightInstall).rejects.toThrow();
    await expect(inFlightDoc).rejects.toThrow();
    await expect(service.importLocalArchive('/archives/any.zip')).rejects.toThrow(/disposed/i);
  });

  it('coalesces concurrent listCatalog() calls across different gameKeys, resets inFlightSyncPromise on error, tracks offline fallback, and bounds autoUpdate to <= 3 concurrency with isolation', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loggerWarnSpy = vi.fn();

    // Prepare 6 installed add-ons (5 eligible for autoUpdate, 1 failing checksum, plus 1 locked by active game, 1 minAppVersion incompatible)
    const zipsV1: Buffer[] = [];
    const zipsV2: Buffer[] = [];
    const v1Manifests: AddonManifest[] = [];
    const v2Manifests: AddonManifest[] = [];

    for (let i = 1; i <= 7; i++) {
      const z1 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from(`v1-${i}`) }]);
      const z2 = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from(`v2-${i}`) }]);
      zipsV1.push(z1);
      zipsV2.push(z2);
      const id = `addon-${i}`;
      v1Manifests.push(makeShimManifest(z1, { id, version: '1.0.0' }));
      v2Manifests.push(
        makeShimManifest(z2, {
          id,
          version: '2.0.0',
          ...(i === 3 ? { sha256: undefined, variants: [{ id: 'default', downloadUrl: `https://addons.example.com/${id}-2.0.0.zip`, sha256: 'f'.repeat(64), shimFiles: ['shim.dll'] }] } : {}),
          ...(i === 6 ? { minAppVersion: '99.0.0' } : {}),
          ...(i === 1 ? { engineCompatibility: ['RPGM'] } : {}),
          ...(i === 2 ? { engineCompatibility: ['Unity'] } : {}),
        })
      );
    }

    let failRegistryNetwork = true;
    let registryFetchCalls = 0;
    let activeZipDownloads = 0;
    let maxConcurrentZipDownloads = 0;

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('registry.json')) {
        registryFetchCalls++;
        if (failRegistryNetwork) {
          throw new Error('ECONNRESET simulated offline error');
        }
        await new Promise((r) => setTimeout(r, 10));
        return new Response(JSON.stringify({ addons: v2Manifests }), { status: 200 });
      }

      const v1Match = /addon-(\d+)-1\.0\.0\.zip$/.exec(url);
      if (v1Match) {
        const idx = Number(v1Match[1]) - 1;
        return new Response(new Uint8Array(zipsV1[idx]), { status: 200 });
      }

      const v2Match = /addon-(\d+)-2\.0\.0\.zip$/.exec(url);
      if (v2Match) {
        const idx = Number(v2Match[1]) - 1;
        activeZipDownloads++;
        maxConcurrentZipDownloads = Math.max(maxConcurrentZipDownloads, activeZipDownloads);
        await new Promise((r) => setTimeout(r, 15));
        activeZipDownloads--;
        return new Response(new Uint8Array(zipsV2[idx]), { status: 200 });
      }

      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const { service, activeGames } = createMemoryHarness({
      fetchFn,
      logger: { warn: loggerWarnSpy },
      initialGames: {
        'rpgm-game': {
          folderPath: '/games/rpgm',
          engine: 'RPG Maker MZ',
        },
        'unity-game': {
          folderPath: '/games/unity',
          engine: 'Unity',
          addons: [{ addonId: 'addon-7', enabled: true }],
        },
      },
    });

    activeGames.add('unity-game');

    // Install v1 of all 7 add-ons
    for (const m of v1Manifests) {
      await service.install(m);
    }

    // 1. Initial registry fetch fails with no cache -> throws AND resets inFlightSyncPromise
    await expect(service.listCatalog()).rejects.toThrow();

    // 2. Online sync: concurrent listCatalog('rpgm-game') and listCatalog('unity-game') coalesce!
    failRegistryNetwork = false;
    const [resRpgm, resUnity] = await Promise.all([
      service.listCatalog('rpgm-game'),
      service.listCatalog('unity-game'),
    ]);

    // 1 failed call + 1 coalesced online call = 2 total registry fetches
    expect(registryFetchCalls).toBe(2);
    expect(resRpgm.offline).toBe(false);
    expect(resUnity.offline).toBe(false);
    expect(resRpgm.compatibility?.['addon-1']).toBe('exact');
    expect(resRpgm.compatibility?.['addon-2']).toBe('incompatible');
    expect(resUnity.compatibility?.['addon-1']).toBe('incompatible');
    expect(resUnity.compatibility?.['addon-2']).toBe('exact');

    // Auto-update concurrency never exceeded 3 across the 5 eligible candidates (1, 2, 3, 4, 5)
    expect(maxConcurrentZipDownloads).toBeLessThanOrEqual(3);
    expect(maxConcurrentZipDownloads).toBeGreaterThanOrEqual(2);

    // addon-1, 2, 4, 5 updated to 2.0.0; addon-3 failed checksum & logged console.warn without blocking 4 & 5;
    // addon-6 skipped (minAppVersion 99.0.0); addon-7 skipped (active game)!
    const installedAfter = new Map((await service.listInstalled()).map((r) => [r.id, r.version]));
    expect(installedAfter.get('addon-1')).toBe('2.0.0');
    expect(installedAfter.get('addon-2')).toBe('2.0.0');
    expect(installedAfter.get('addon-3')).toBe('1.0.0');
    expect(installedAfter.get('addon-4')).toBe('2.0.0');
    expect(installedAfter.get('addon-5')).toBe('2.0.0');
    expect(installedAfter.get('addon-6')).toBe('1.0.0');
    expect(installedAfter.get('addon-7')).toBe('1.0.0');
    expect(warnSpy).not.toHaveBeenCalled();
    expect(loggerWarnSpy.mock.calls.some((call) => JSON.stringify(call).includes('addon-3'))).toBe(true);
    expect(resRpgm.updateSummary?.updatedAddonIds).toEqual(['addon-1', 'addon-2', 'addon-4', 'addon-5']);
    expect(resRpgm.updateSummary?.failedAddonIds).toEqual(['addon-3']);
    expect(resRpgm.updateSummary?.availableAddonIds).toEqual(['addon-7', 'addon-3']);

    // 3. Subsequent network failure falls back to written cache with offline: true
    failRegistryNetwork = true;
    const offlineResult = await service.listCatalog();
    expect(offlineResult.offline).toBe(true);
    expect(offlineResult.updateSummary).toBeUndefined();
    expect(offlineResult.addons).toHaveLength(7);
    expect(JSON.stringify(loggerWarnSpy.mock.calls)).toContain('registry.offlineFallback');
  });

  it('locks uninstall and per-game config mutations while a game is active and prunes orphaned references on uninstall', async () => {
    const zipBuf = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v1') }]);
    const manifest = makeShimManifest(zipBuf, { id: 'lock-addon' });
    const fetchFn = vi.fn(
      async () => new Response(new Uint8Array(zipBuf), { status: 200 })
    ) as unknown as typeof fetch;

    const { service, activeGames, games, archivedGames } = createMemoryHarness({
      fetchFn,
      initialGames: {
        'g-active': {
          folderPath: '/games/active',
          addons: [{ addonId: 'lock-addon', enabled: true }],
        },
      },
      initialArchivedGames: {
        'g-arch': {
          folderPath: '/games/arch',
          addons: [{ addonId: 'lock-addon', enabled: false }],
        },
      },
    });

    await service.install(manifest);
    activeGames.add('g-active');

    await expect(service.uninstall('lock-addon')).rejects.toThrow(/active game/i);
    await expect(
      service.setGameAddonConfig('g-active', { addonId: 'lock-addon', enabled: false })
    ).rejects.toThrow(/active/i);
    await expect(service.removeGameAddonConfig('g-active', 'lock-addon')).rejects.toThrow(
      /active/i
    );

    // Stop active game -> config updates and uninstall pruning succeed
    activeGames.clear();
    const updatedConfigs = await service.setGameAddonConfig('g-active', {
      addonId: 'lock-addon',
      enabled: true,
      settings: { fpsCap: 120 },
    });
    expect(updatedConfigs).toEqual([
      { addonId: 'lock-addon', enabled: true, settings: { fpsCap: 120 } },
    ]);

    const afterRemove = await service.removeGameAddonConfig('g-active', 'lock-addon');
    expect(afterRemove).toEqual([]);

    // Re-add config on g-active, then uninstall -> prunes both games and archivedGames
    await service.setGameAddonConfig('g-active', { addonId: 'lock-addon', enabled: true });
    await service.uninstall('lock-addon');
    expect(games['g-active'].addons).toBeUndefined();
    expect(archivedGames['g-arch'].addons).toBeUndefined();
  });

  it('enforces local containment/size and remote SSRF/Content-Length/timeout/UTF-8 streaming bounds in getDoc()', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const memFs = new InMemoryAddonFileSystem();

    await memFs.mkdir('/addons/doc-test', { recursive: true });
    await memFs.mkdir('/outside', { recursive: true });
    await memFs.writeFile('/outside/secret.md', 'TOP SECRET');

    const baseManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'doc-test',
      name: 'Doc Test',
      version: '1.0.0',
      author: 'Yume',
      description: 'Doc test add-on',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'launch-args',
      readmeUrl: 'https://addons.example.com/README.md',
    });

    await memFs.writeFile(
      '/addons/installed.json',
      JSON.stringify({
        schemaVersion: 1,
        addons: [
          {
            id: 'doc-test',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: false,
            autoUpdate: false,
            installDir: '/addons/doc-test',
            manifest: baseManifest,
          },
        ],
      })
    );

    let remoteResponseFactory: () => Promise<Response> = async () =>
      new Response('# Remote Fallback Readme', { status: 200 });

    const fetchFn = vi.fn(async () => remoteResponseFactory()) as unknown as typeof fetch;

    const { service } = createMemoryHarness({
      fs: memFs,
      fetchFn,
      docFetchTimeoutMs: 500,
    });

    // 1. Missing local README.md (ENOENT on realpath) -> falls back to remote readmeUrl; missing changelogUrl -> null
    expect(await service.getDoc('doc-test', 'readme')).toBe('# Remote Fallback Readme');
    expect(await service.getDoc('doc-test', 'changelog')).toBeNull();

    // 1b. ENOENT on stat(candidateReal) (TOCTOU vanish after realpath) -> also falls back to remote readmeUrl
    await memFs.writeFile('/addons/doc-test/README.md', 'transient');
    const origStat = memFs.stat.bind(memFs);
    const statSpy = vi.spyOn(memFs, 'stat').mockImplementationOnce(async (p: string) => {
      if (p.endsWith('README.md')) {
        const err = new Error('ENOENT: vanished') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return origStat(p);
    });
    expect(await service.getDoc('doc-test', 'readme')).toBe('# Remote Fallback Readme');
    statSpy.mockRestore();
    await memFs.unlink('/addons/doc-test/README.md');

    // 2. Exact 1_048_576-byte local README.md succeeds; 1_048_577-byte local README.md rejects with ARCHIVE_LIMIT_EXCEEDED without readFile
    const exact1MiB = 'A'.repeat(MAX_ADDON_DOC_BYTES);
    await memFs.writeFile('/addons/doc-test/README.md', exact1MiB);
    expect((await service.getDoc('doc-test', 'readme'))?.length).toBe(MAX_ADDON_DOC_BYTES);

    await memFs.writeFile('/addons/doc-test/README.md', 'B'.repeat(MAX_ADDON_DOC_BYTES + 1));
    const readSpyOversize = vi.spyOn(memFs, 'readFile');
    await expect(service.getDoc('doc-test', 'readme')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    expect(
      readSpyOversize.mock.calls.some(([p]) => String(p).endsWith('README.md'))
    ).toBe(false);
    readSpyOversize.mockRestore();
    await memFs.unlink('/addons/doc-test/README.md');

    // 3. Symlinked README.md -> throws PATH_CONTAINMENT_VIOLATION without calling readFile
    memFs.addSymlink('/addons/doc-test/README.md', '/outside/secret.md');
    const readSpySymlink = vi.spyOn(memFs, 'readFile');
    await expect(service.getDoc('doc-test', 'readme')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
    expect(
      readSpySymlink.mock.calls.some(([p]) => String(p).endsWith('secret.md'))
    ).toBe(false);
    readSpySymlink.mockRestore();
    await memFs.unlink('/addons/doc-test/README.md');

    // 4. Directory README.md/ -> throws without calling readFile
    await memFs.mkdir('/addons/doc-test/README.md', { recursive: true });
    const readSpyDir = vi.spyOn(memFs, 'readFile');
    await expect(service.getDoc('doc-test', 'readme')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
    expect(
      readSpyDir.mock.calls.some(([p]) => String(p).endsWith('README.md'))
    ).toBe(false);
    readSpyDir.mockRestore();
    await memFs.rmdir('/addons/doc-test/README.md');

    // 5. Remote Content-Length > 1_048_576 short-circuits without reading chunks
    const getReaderSpy = vi.fn();
    const cancelBodySpy = vi.fn(async () => undefined);
    remoteResponseFactory = async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(MAX_ADDON_DOC_BYTES + 100) }),
        body: {
          getReader: getReaderSpy,
          cancel: cancelBodySpy,
        },
      }) as unknown as Response;

    await expect(service.getDoc('doc-test', 'readme')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect(cancelBodySpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();

    // 6. Remote response.body === null returns ''
    remoteResponseFactory = async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
      }) as unknown as Response;
    expect(await service.getDoc('doc-test', 'readme')).toBe('');

    // 7. Split multi-byte UTF-8 chunks decode cleanly
    const fullUtf8 = Buffer.from('日本語のドキュメント 🚀 テスト完了', 'utf8');
    const split1 = fullUtf8.subarray(0, 4); // Splits inside second 3-byte Japanese character!
    const split2 = fullUtf8.subarray(4, 29); // Splits inside 4-byte rocket emoji!
    const split3 = fullUtf8.subarray(29);
    remoteResponseFactory = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(split1));
          ctrl.enqueue(new Uint8Array(split2));
          ctrl.enqueue(new Uint8Array(split3));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200 });
    };
    expect(await service.getDoc('doc-test', 'readme')).toBe(
      '日本語のドキュメント 🚀 テスト完了'
    );

    // 8. Stalled stream under vi.useFakeTimers() times out, cancels reader, and releases lock
    vi.useFakeTimers();
    const readerCancel = vi.fn(async () => undefined);
    const readerReleaseLock = vi.fn();
    remoteResponseFactory = async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
            cancel: readerCancel,
            releaseLock: readerReleaseLock,
          }),
          cancel: vi.fn(async () => undefined),
        },
      }) as unknown as Response;

    const stalledPromise = service.getDoc('doc-test', 'readme');
    const stalledAssertion = expect(stalledPromise).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(600);
    await stalledAssertion;
    expect(readerCancel).toHaveBeenCalled();
    expect(readerReleaseLock).toHaveBeenCalledTimes(1);
  });

  it('resolves local LICENSE / LICENSE.md / LICENSE.txt with containment checks and falls back to manifest.licenseUrl', async () => {
    const memFs = new InMemoryAddonFileSystem();
    await memFs.mkdir('/addons/lic-addon', { recursive: true });
    await memFs.mkdir('/addons/no-lic-addon', { recursive: true });
    await memFs.mkdir('/outside', { recursive: true });
    await memFs.writeFile('/outside/LICENSE', 'SECRET');

    await memFs.writeFile(
      '/addons/installed.json',
      JSON.stringify({
        schemaVersion: 1,
        addons: [
          {
            id: 'lic-addon',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: false,
            autoUpdate: false,
            installDir: '/addons/lic-addon',
            manifest: parseAddonManifest({
              manifestVersion: 1,
              id: 'lic-addon',
              name: 'License Test',
              version: '1.0.0',
              author: 'Test',
              description: 'Desc',
              engineCompatibility: '*',
              category: 'utility',
              strategy: 'launch-args',
              licenseUrl: 'https://addons.example.com/LICENSE',
            }),
          },
          {
            id: 'no-lic-addon',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: false,
            autoUpdate: false,
            installDir: '/addons/no-lic-addon',
            manifest: parseAddonManifest({
              manifestVersion: 1,
              id: 'no-lic-addon',
              name: 'No License',
              version: '1.0.0',
              author: 'Test',
              description: 'Desc',
              engineCompatibility: '*',
              category: 'utility',
              strategy: 'launch-args',
            }),
          },
        ],
      })
    );

    const { service } = createMemoryHarness({
      fs: memFs,
      fetchFn: (async () => new Response('MIT License (Remote)', { status: 200 })) as typeof fetch,
    });

    // Remote fallback when no local LICENSE file exists; null when licenseUrl is omitted
    expect(await service.getDoc('lic-addon', 'license')).toBe('MIT License (Remote)');
    expect(await service.getDoc('no-lic-addon', 'license')).toBeNull();

    // Candidate order: LICENSE.txt -> LICENSE.md -> LICENSE
    await memFs.writeFile('/addons/lic-addon/LICENSE.txt', 'License TXT');
    expect(await service.getDoc('lic-addon', 'license')).toBe('License TXT');

    await memFs.writeFile('/addons/lic-addon/LICENSE.md', 'License MD');
    expect(await service.getDoc('lic-addon', 'license')).toBe('License MD');

    await memFs.writeFile('/addons/lic-addon/LICENSE', 'License Exact');
    expect(await service.getDoc('lic-addon', 'license')).toBe('License Exact');

    // Symlinked LICENSE rejects with PATH_CONTAINMENT_VIOLATION
    await memFs.unlink('/addons/lic-addon/LICENSE');
    memFs.addSymlink('/addons/lic-addon/LICENSE', '/outside/LICENSE');
    await expect(service.getDoc('lic-addon', 'license')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
  });

  it('evaluates engine compatibility accurately across RPG Maker MZ, Adobe Flash, HTML / WebGL, and KiriKiri', async () => {
    const memFs = new InMemoryAddonFileSystem();
    await memFs.mkdir('/addons', { recursive: true });

    const ruleSets: Array<{ id: string; rules: AddonManifest['engineCompatibility'] }> = [
      { id: 'rule-rpgm-any', rules: ['RPGM'] },
      { id: 'rule-rpgm-mz', rules: [{ tag: 'RPGM', variants: ['mz'] }] },
      { id: 'rule-rpgm-mv', rules: [{ tag: 'RPGM', variants: ['mv'] }] },
      { id: 'rule-flash', rules: ['Flash'] },
      { id: 'rule-html', rules: ['HTML'] },
      { id: 'rule-others', rules: ['Others'] },
    ];

    await memFs.writeFile(
      '/addons/installed.json',
      JSON.stringify({
        schemaVersion: 1,
        addons: ruleSets.map((item, index) => ({
          id: item.id,
          version: '1.0.0',
          installedAt: `2026-01-01T00:0${index}:00.000Z`,
          pinned: false,
          autoUpdate: false,
          manifest: parseAddonManifest({
            manifestVersion: 1,
            id: item.id,
            name: item.id,
            version: '1.0.0',
            author: 'Yume',
            description: item.id,
            engineCompatibility: item.rules,
            category: 'utility',
            strategy: 'launch-args',
          }),
        })),
      })
    );

    const { service } = createMemoryHarness({
      fs: memFs,
      initialGames: {
        'g-mz': { folderPath: '/g/mz', engine: 'RPG Maker MZ' },
        'g-flash': { folderPath: '/g/flash', engine: 'Adobe Flash' },
        'g-html': { folderPath: '/g/html', engine: 'HTML / WebGL' },
        'g-kirikiri': { folderPath: '/g/kk', engine: 'KiriKiri' },
      },
    });

    const mapResults = async (gameKey: string) => {
      const list = await service.listForGame(gameKey);
      return Object.fromEntries(list.map((entry) => [entry.record.id, entry.compatibility]));
    };

    expect(await mapResults('g-mz')).toEqual({
      'rule-rpgm-any': 'exact',
      'rule-rpgm-mz': 'exact',
      'rule-rpgm-mv': 'incompatible',
      'rule-flash': 'incompatible',
      'rule-html': 'incompatible',
      'rule-others': 'incompatible',
    });

    expect(await mapResults('g-flash')).toEqual({
      'rule-rpgm-any': 'incompatible',
      'rule-rpgm-mz': 'incompatible',
      'rule-rpgm-mv': 'incompatible',
      'rule-flash': 'exact',
      'rule-html': 'incompatible',
      'rule-others': 'incompatible',
    });

    expect(await mapResults('g-html')).toEqual({
      'rule-rpgm-any': 'incompatible',
      'rule-rpgm-mz': 'incompatible',
      'rule-rpgm-mv': 'incompatible',
      'rule-flash': 'incompatible',
      'rule-html': 'exact',
      'rule-others': 'incompatible',
    });

    expect(await mapResults('g-kirikiri')).toEqual({
      'rule-rpgm-any': 'incompatible',
      'rule-rpgm-mz': 'incompatible',
      'rule-rpgm-mv': 'incompatible',
      'rule-flash': 'incompatible',
      'rule-html': 'incompatible',
      'rule-others': 'exact',
    });
  });

  it('persists SentRequestsStore atomically in unmocked os.tmpdir(), quarantines corrupt/polluted payloads, rejects schemaVersion: 2, and encodes URLSearchParams GitHub URLs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tmpRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'yume-sent-requests-'));
    tempDirs.push(tmpRoot);
    const filePath = path.join(tmpRoot, 'sent-requests.json');

    let seq = 0;
    const store = new SentRequestsStore({
      filePath,
      nowFn: () => 1_710_000_000_000 + seq * 1000,
      idGenerator: () => `req-${++seq}`,
      logger: createSanitizedAddonLogger(),
    });

    // 1. Cold start ENOENT returns empty envelope without creating file on disk
    expect(await store.list()).toEqual([]);
    await expect(fsPromises.access(filePath)).rejects.toThrow();

    // 2. Concurrent creates serialize without lost writes and encode special chars via URLSearchParams
    const results = await Promise.all([
      store.create({
        toolName: 'RPGM Tool & Patcher #1?',
        toolUrl: 'https://example.com/tool?ref=1#top',
        targetEngines: 'RPG Maker MZ / MV',
        description: 'Supports UTF-8 日本語 & fast patching',
        questions: { isOpenSource: 'yes', modifiesGameFiles: false },
      }),
      store.create({
        toolName: 'Second Tool',
        toolUrl: 'http://example.org/second',
      }),
      store.create({
        toolName: 'Third Tool',
        toolUrl: 'https://example.net/third',
      }),
    ]);

    expect(results).toHaveLength(3);
    const draftParsed = new URL(results[0].draftIssueUrl);
    expect(draftParsed.origin + draftParsed.pathname).toBe(
      'https://github.com/yumeshelf/addon-registry/issues/new'
    );
    expect(draftParsed.searchParams.get('title')).toBe(
      '[Add-on Request] RPGM Tool & Patcher #1?'
    );
    expect(draftParsed.searchParams.get('body')).toContain('RPG Maker MZ / MV');

    const searchParsed = new URL(results[0].record.searchIssueUrl);
    expect(searchParsed.origin + searchParsed.pathname).toBe(
      'https://github.com/yumeshelf/addon-registry/issues'
    );
    expect(searchParsed.searchParams.get('q')).toBe(
      'is:issue in:title RPGM Tool & Patcher #1?'
    );

    // Update issueUrl and delete one entry
    const updated = await store.updateIssueUrl(
      results[0].record.id,
      'https://github.com/yumeshelf/addon-registry/issues/42'
    );
    expect(updated.issueUrl).toBe('https://github.com/yumeshelf/addon-registry/issues/42');
    expect(await store.delete(results[1].record.id)).toBe(true);
    expect(await store.delete('non-existent')).toBe(false);

    const persistedRaw = JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
    expect(persistedRaw.schemaVersion).toBe(SENT_REQUESTS_SCHEMA_VERSION);
    expect(persistedRaw.requests).toHaveLength(2);

    // 3. Validation guards: description > 1500 chars and non-http(s) URLs rejected
    await expect(
      store.create({
        toolName: 'Bad Desc',
        toolUrl: 'https://example.com',
        description: 'x'.repeat(1501),
      })
    ).rejects.toThrow(/1500/);
    await expect(
      store.create({
        toolName: 'Bad Url',
        toolUrl: 'javascript:alert(1)',
      })
    ).rejects.toThrow(/https:|http:/);
    await expect(store.updateIssueUrl(results[0].record.id, 'file:///etc/passwd')).rejects.toThrow(
      /https:|http:/
    );

    // 4. Unsupported future schemaVersion: 2 throws without quarantining or modifying disk
    const futurePayload = JSON.stringify({ schemaVersion: 2, requests: [] }, null, 2);
    await fsPromises.writeFile(filePath, futurePayload, 'utf8');
    await expect(store.list()).rejects.toThrow(/schemaVersion/i);
    expect(await fsPromises.readFile(filePath, 'utf8')).toBe(futurePayload);
    expect(
      (await fsPromises.readdir(tmpRoot)).filter((name) => name.includes('.corrupt.'))
    ).toHaveLength(0);

    // 5. Prototype-polluted or invalid-URL disk payload quarantines to .corrupt.* and logs sanitized console.warn
    await fsPromises.writeFile(
      filePath,
      '{"schemaVersion":1,"__proto__":{"polluted":true},"requests":[]}',
      'utf8'
    );
    expect(await store.list()).toEqual([]);
    const afterPollutedFiles = await fsPromises.readdir(tmpRoot);
    expect(afterPollutedFiles.filter((name) => name.includes('.corrupt.'))).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();

    // Invalid URL in stored element also quarantines
    await fsPromises.writeFile(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        requests: [
          {
            id: 'r1',
            toolName: 'Evil',
            toolUrl: 'javascript:evil()',
            createdAt: '2026-01-01T00:00:00.000Z',
            searchIssueUrl: 'https://github.com/yumeshelf/addon-registry/issues?q=Evil',
          },
        ],
      }),
      'utf8'
    );
    expect(await store.list()).toEqual([]);
    const afterBadUrlFiles = await fsPromises.readdir(tmpRoot);
    expect(afterBadUrlFiles.filter((name) => name.includes('.corrupt.'))).toHaveLength(2);
  });
});

function makeTaskManifest(
  zipBuf: Buffer,
  overrides: Record<string, unknown> = {}
): AddonManifest {
  const id = typeof overrides.id === 'string' ? overrides.id : 'rpgm-pre-translator';
  const version = typeof overrides.version === 'string' ? overrides.version : '1.0.0';
  return parseAddonManifest({
    manifestVersion: 1,
    id,
    name: `Task ${id}`,
    version,
    author: 'YumeShelf',
    description: 'Batch task add-on',
    engineCompatibility: ['RPGM'],
    category: 'translation',
    strategy: 'task',
    variants: [
      {
        id: 'default',
        downloadUrl: `https://addons.example.com/${id}-${version}.zip`,
        sha256: sha256Hex(zipBuf),
        entryPoint: 'bin/tool.exe',
      },
    ],
    actions: [
      {
        id: 'pre-translate',
        label: 'Pre-Translate',
        argsTemplate: ['translate', '--dir', '{{gameDir}}', '--lang', '{{targetLang}}'],
        inputSchema: [
          {
            key: 'targetLang',
            type: 'select',
            label: 'Target Language',
            options: ['en', 'ja', 'zh'],
            required: true,
          },
        ],
        progressFormat: 'json-stream',
        mutatesGameFiles: true,
        cancellable: true,
      },
      {
        id: 'scan-only',
        label: 'Scan Only',
        argsTemplate: ['scan', '{{gameDir}}'],
        mutatesGameFiles: false,
      },
    ],
    ...overrides,
  });
}

function createMockTaskChild(pid = 4321): ChildProcess & EventEmitter {
  const emitter = new EventEmitter() as ChildProcess & EventEmitter;
  Object.assign(emitter, {
    pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  return emitter;
}

async function seedInstalledTaskAddon(
  memFs: InMemoryAddonFileSystem,
  manifest: AddonManifest,
  autoUpdate = true
): Promise<InstalledAddonStore> {
  const addonDir = `/addons/${manifest.id}`;
  await memFs.mkdir(`${addonDir}/bin`, { recursive: true });
  await memFs.writeFileAtomic(`${addonDir}/bin/tool.exe`, Buffer.from('bin'));
  const store = new InstalledAddonStore('/addons/installed.json', memFs);
  await store.upsert({
    id: manifest.id,
    version: manifest.version,
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate,
    installDir: addonDir,
    manifest,
  });
  return store;
}

describe('AddonHostService task runner integration & mutual exclusion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates task inputs strictly against inputSchema and rejects undeclared keys and invalid select options', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v1') }]);
    const manifest = makeTaskManifest(zipBuf);
    const installedStore = await seedInstalledTaskAddon(memFs, manifest);
    const spawnedChildren: Array<ChildProcess & EventEmitter> = [];
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: () => {
        const c = createMockTaskChild(5100 + spawnedChildren.length);
        spawnedChildren.push(c);
        return c;
      },
    });

    const { service } = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      initialGames: {
        'g-1': { folderPath: '/games/rpg-1', title: 'My RPG', addons: [] },
      },
    });

    // Undeclared input key attempting to shadow addonSettings
    await expect(
      service.enqueueAddonTask({
        gameKey: 'g-1',
        addonId: manifest.id,
        actionId: 'pre-translate',
        inputs: { targetLang: 'en', secretOverride: 'evil' },
      })
    ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT');

    // Invalid select option
    await expect(
      service.enqueueAddonTask({
        gameKey: 'g-1',
        addonId: manifest.id,
        actionId: 'pre-translate',
        inputs: { targetLang: 'klingon' },
      })
    ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT');

    expect(service.listAddonTasks().active).toBeNull();
    expect(service.listAddonTasks().queued).toHaveLength(0);
    await service.dispose();
  });

  it('blocks enqueueAddonTask when isGameActive transitions from false to true during async lookup', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v1') }]);
    const manifest = makeTaskManifest(zipBuf);
    const installedStore = await seedInstalledTaskAddon(memFs, manifest);
    const recordDeferred = createDeferred<any>();
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: () => createMockTaskChild(),
    });

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      initialGames: {
        'g-race': { folderPath: '/games/rpg-race', addons: [] },
      },
    });

    vi.spyOn(harness.libraryState, 'getGameRecord').mockImplementationOnce(
      () => recordDeferred.promise
    );

    const enqueuePromise = harness.service.enqueueAddonTask({
      gameKey: 'g-race',
      addonId: manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'en' },
    });

    // Game becomes active while enqueueAddonTask is awaiting getGameRecord()
    harness.activeGames.add('g-race');
    recordDeferred.resolve({ folderPath: '/games/rpg-race', addons: [] });

    await expect(enqueuePromise).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'TASK_GAME_ACTIVE_CONFLICT'
    );
    expect(harness.service.listAddonTasks().active).toBeNull();
    expect(harness.service.listAddonTasks().queued).toHaveLength(0);
    await harness.service.dispose();
  });

  it('blocks enqueueAddonTask while handleBeforeLaunch is suspended and releases launchingGameKeys on both resolve and reject', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v1') }]);
    const manifest = makeTaskManifest(zipBuf);
    const installedStore = await seedInstalledTaskAddon(memFs, manifest);
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: () => createMockTaskChild(),
      killTreeFn: vi.fn(),
    });

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      initialGames: {
        'g-launch': { folderPath: '/games/rpg-launch', addons: [] },
      },
    });

    // 1) Suspended on getGameRecord -> resolves normally with isGameActive === false
    const launchGate1 = createDeferred<any>();
    vi.spyOn(harness.libraryState, 'getGameRecord').mockImplementationOnce(
      () => launchGate1.promise
    );

    const beforeLaunch1 = harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-launch',
      exePath: '/games/rpg-launch/Game.exe',
      launchParams: {
        command: '/games/rpg-launch/Game.exe',
        args: [],
        cwd: '/games/rpg-launch',
        env: {},
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    // While handleBeforeLaunch is suspended, enqueueAddonTask must reject with TASK_GAME_ACTIVE_CONFLICT
    await expect(
      harness.service.enqueueAddonTask({
        gameKey: 'g-launch',
        addonId: manifest.id,
        actionId: 'pre-translate',
        inputs: { targetLang: 'en' },
      })
    ).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'TASK_GAME_ACTIVE_CONFLICT'
    );
    expect(harness.service.listAddonTasks().active).toBeNull();

    // Settle handleBeforeLaunch via resolution -> launchingGameKeys released by finally
    launchGate1.resolve({ folderPath: '/games/rpg-launch', addons: [] });
    await beforeLaunch1;

    // 2) Suspended on getGameRecord -> rejects -> launchingGameKeys still released by finally
    const launchGate2 = createDeferred<any>();
    vi.spyOn(harness.libraryState, 'getGameRecord').mockImplementationOnce(
      () => launchGate2.promise
    );

    const beforeLaunch2 = harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-launch',
      exePath: '/games/rpg-launch/Game.exe',
      launchParams: {
        command: '/games/rpg-launch/Game.exe',
        args: [],
        cwd: '/games/rpg-launch',
        env: {},
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    await expect(
      harness.service.enqueueAddonTask({
        gameKey: 'g-launch',
        addonId: manifest.id,
        actionId: 'pre-translate',
        inputs: { targetLang: 'en' },
      })
    ).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'TASK_GAME_ACTIVE_CONFLICT'
    );

    launchGate2.reject(new Error('DB read error'));
    await expect(beforeLaunch2).rejects.toThrow('DB read error');

    // Subsequent enqueueAddonTask must now succeed
    const enqueued = await harness.service.enqueueAddonTask({
      gameKey: 'g-launch',
      addonId: manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'en' },
    });
    expect(enqueued.gameKey).toBe('g-launch');
    expect(harness.service.listAddonTasks().active?.taskId).toBe(enqueued.taskId);
    await harness.service.dispose();
  });

  it('blocks onBeforeLaunch with GAME_LAUNCH_TASK_CONFLICT when a mutating task is active even if gameRecord.addons is empty', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v1') }]);
    const manifest = makeTaskManifest(zipBuf);
    const installedStore = await seedInstalledTaskAddon(memFs, manifest);
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: () => createMockTaskChild(),
      killTreeFn: vi.fn(),
    });

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      initialGames: {
        'g-empty-addons': { folderPath: '/games/rpg-empty', addons: [] },
      },
    });

    await harness.service.enqueueAddonTask({
      gameKey: 'g-empty-addons',
      addonId: manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'en' },
    });

    await expect(
      harness.hooks[0].onBeforeLaunch!({
        gameKey: 'g-empty-addons',
        exePath: '/games/rpg-empty/Game.exe',
        launchParams: {
          command: '/games/rpg-empty/Game.exe',
          args: [],
          cwd: '/games/rpg-empty',
          env: {},
          runnerMode: 'native',
          targetPlatform: 'windows',
        },
      })
    ).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'GAME_LAUNCH_TASK_CONFLICT'
    );
    await harness.service.dispose();
  });

  it('defers background auto-update in listCatalog while a task for that addonId is active without cancelling the task', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const v1Zip = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v1') }]);
    const v2Zip = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v2') }]);
    const v1Manifest = makeTaskManifest(v1Zip, { version: '1.0.0' });
    const v2Manifest = makeTaskManifest(v2Zip, { version: '2.0.0' });
    const installedStore = await seedInstalledTaskAddon(memFs, v1Manifest, true);
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: () => createMockTaskChild(7001),
      killTreeFn: vi.fn(),
    });

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('.zip')) {
        return new Response(new Uint8Array(v2Zip), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          addons: [v2Manifest],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      fetchFn,
      initialGames: {
        'g-upd': { folderPath: '/games/rpg-upd', addons: [] },
      },
    });

    const task = await harness.service.enqueueAddonTask({
      gameKey: 'g-upd',
      addonId: v1Manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'en' },
    });

    await harness.service.listCatalog();

    // Installed version must remain 1.0.0 and active task must still be running
    const installed = (await installedStore.load()).addons;
    expect(installed.find((a) => a.id === v1Manifest.id)?.version).toBe('1.0.0');
    expect(harness.service.listAddonTasks().active?.taskId).toBe(task.taskId);
    expect(harness.service.listAddonTasks().active?.status).toBe('running');
    await harness.service.dispose();
  });

  it('isolates taskRunner.dispose() and companionSupervisor.dispose() errors during before-quit teardown', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const taskRunner = new TaskRunnerService({ fs: memFs });
    const companionSupervisor = new CompanionSupervisor({ fs: memFs });
    const taskDisposeSpy = vi
      .spyOn(taskRunner, 'dispose')
      .mockRejectedValueOnce(new Error('task runner teardown boom'));
    const companionDisposeSpy = vi
      .spyOn(companionSupervisor, 'dispose')
      .mockResolvedValueOnce(undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { service } = createMemoryHarness({
      fs: memFs,
      taskRunner,
      companionSupervisor,
    });

    await expect(service.dispose()).resolves.toBeUndefined();
    expect(taskDisposeSpy).toHaveBeenCalledTimes(1);
    expect(companionDisposeSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalled();
  });

  it('rejects uninstalled addonId and undeclared keys, enforces fail-fast and lazy credential resolution, and purges credentials on uninstall', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'bin/tool.exe', data: Buffer.from('v1') }]);
    const manifest = makeTaskManifest(zipBuf, {
      id: 'cred-task-addon',
      credentialsSchema: [
        { key: 'api_key', label: 'API Key', envVar: 'TRANSLATOR_API_KEY', required: true },
        { key: 'org_id', label: 'Org ID' },
      ],
    });
    const installedStore = await seedInstalledTaskAddon(memFs, manifest);

    const credentialVault = new AddonCredentialVault({
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.alloc(0),
        decryptString: () => '',
      },
      credentialsFilePath: '/addons/credentials.enc',
    });

    const spawned: Array<{ child: ChildProcess & EventEmitter; env?: NodeJS.ProcessEnv }> = [];
    const killTreeFn = vi.fn();
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: (_cmd, _args, opts) => {
        const c = createMockTaskChild(8100 + spawned.length);
        spawned.push({ child: c, env: opts.env });
        return c;
      },
      killTreeFn,
    });

    const { service } = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      credentialVault,
      initialGames: {
        'g-cred': { folderPath: '/games/rpg-cred', addons: [] },
      },
    });

    // 1. Uninstalled addonId and undeclared key rejected
    await expect(service.getAddonCredentialsStatus('not-installed')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_INVALID_KEY'
    );
    await expect(service.setAddonCredential(manifest.id, 'undeclared_key', 'val')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_INVALID_KEY'
    );
    await expect(service.deleteAddonCredential(manifest.id, 'undeclared_key')).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_INVALID_KEY'
    );

    // 2. Fail-fast CREDENTIAL_MISSING when required key is not configured
    await expect(
      service.enqueueAddonTask({
        gameKey: 'g-cred',
        addonId: manifest.id,
        actionId: 'pre-translate',
        inputs: { targetLang: 'en' },
      })
    ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_MISSING');

    // 3. Configure credential and enqueue two tasks (t1 active, t2 queued)
    await service.setAddonCredential(manifest.id, 'api_key', 'sk-live-secret-1234');
    const status = await service.getAddonCredentialsStatus(manifest.id);
    expect(status).toEqual({
      persistenceMode: 'session-memory',
      configured: { api_key: true, org_id: false },
    });

    const t1 = await service.enqueueAddonTask({
      gameKey: 'g-cred',
      addonId: manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'en' },
    });
    const t2 = await service.enqueueAddonTask({
      gameKey: 'g-cred',
      addonId: manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'ja' },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(1);
    expect(spawned[0].env?.TRANSLATOR_API_KEY).toBe('sk-live-secret-1234');

    // Delete credential while t2 is still queued -> t2 must fail with CREDENTIAL_MISSING without spawning!
    await service.deleteAddonCredential(manifest.id, 'api_key');
    spawned[0].child.emit('close', 0, null);
    await new Promise((r) => setTimeout(r, 10));

    expect(spawned).toHaveLength(1); // t2 was NOT spawned
    const recent = service.listAddonTasks().recent;
    const t2Record = recent.find((r) => r.taskId === t2.taskId);
    expect(t2Record?.status).toBe('failed');
    if (t2Record?.status === 'failed') {
      expect(t2Record.errorCode).toBe('CREDENTIAL_MISSING');
    }
    expect(t1.taskId).toBeTruthy();

    // 4. Re-add credential, start a task, then uninstall -> cancels task and purges credentials
    await service.setAddonCredential(manifest.id, 'api_key', 'sk-uninstall-secret');
    await service.enqueueAddonTask({
      gameKey: 'g-cred',
      addonId: manifest.id,
      actionId: 'pre-translate',
      inputs: { targetLang: 'en' },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toHaveLength(2);

    await service.uninstall(manifest.id);
    expect(killTreeFn).toHaveBeenCalledTimes(1);
    const resolvedAfterUninstall = await credentialVault.resolveEnvForAddon(
      manifest.id,
      manifest.credentialsSchema!
    );
    expect(resolvedAfterUninstall.env).toEqual({});
    expect(resolvedAfterUninstall.missingRequired).toEqual(['api_key']);
    await service.dispose();
  });

  it('injects companion credentials into companionSupervisor.launch without mutating plan.launchEnv and warns non-fatally when required credentials are missing', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'bin/companion.exe', data: Buffer.from('bin') }]);
    const compWithSecret = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-secret',
      name: 'Companion With Secret',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Companion with credentials',
      engineCompatibility: ['RPGM'],
      category: 'translation',
      strategy: 'companion',
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/comp-secret-1.0.0.zip',
          sha256: sha256Hex(zipBuf),
          entryPoint: 'bin/companion.exe',
        },
      ],
      credentialsSchema: [
        { key: 'api_key', label: 'API Key', envVar: 'COMP_API_KEY', required: true },
      ],
    });
    const compMissingSecret = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-missing',
      name: 'Companion Missing Secret',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Companion with missing credentials',
      engineCompatibility: ['RPGM'],
      category: 'translation',
      strategy: 'companion',
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/comp-missing-1.0.0.zip',
          sha256: sha256Hex(zipBuf),
          entryPoint: 'bin/companion.exe',
        },
      ],
      credentialsSchema: [
        { key: 'token', label: 'Token', envVar: 'MISSING_TOKEN', required: true },
      ],
    });

    await memFs.mkdir('/addons/comp-secret/bin', { recursive: true });
    await memFs.writeFileAtomic('/addons/comp-secret/bin/companion.exe', Buffer.from('bin'));
    await memFs.mkdir('/addons/comp-missing/bin', { recursive: true });
    await memFs.writeFileAtomic('/addons/comp-missing/bin/companion.exe', Buffer.from('bin'));
    await memFs.mkdir('/games/rpg-comp', { recursive: true });

    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: compWithSecret.id,
      version: compWithSecret.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/comp-secret',
      manifest: compWithSecret,
    });
    await installedStore.upsert({
      id: compMissingSecret.id,
      version: compMissingSecret.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/comp-missing',
      manifest: compMissingSecret,
    });

    const credentialVault = new AddonCredentialVault({
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.alloc(0),
        decryptString: () => '',
      },
      credentialsFilePath: '/addons/credentials.enc',
    });
    await credentialVault.setCredential('comp-secret', 'api_key', 'comp-secret-val-999');

    const launchedEnvs: Array<{ addonId: string; env?: NodeJS.ProcessEnv }> = [];
    const companionSupervisor = new CompanionSupervisor({
      fs: memFs,
      gracefulShutdownTimeoutMs: 10,
      killTreeFn: vi.fn(),
      spawnFn: (_cmd, _args, opts) => {
        launchedEnvs.push({ addonId: _cmd.includes('comp-secret') ? 'comp-secret' : 'comp-missing', env: opts.env });
        return createFakeChildProcess(9500 + launchedEnvs.length);
      },
    });
    const warnSpy = vi.fn();

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      credentialVault,
      companionSupervisor,
      logger: { warn: warnSpy },
      initialGames: {
        'g-comp': {
          folderPath: '/games/rpg-comp',
          addons: [
            { addonId: 'comp-secret', enabled: true },
            { addonId: 'comp-missing', enabled: true },
          ],
        },
      },
    });

    const result = await harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-comp',
      exePath: '/games/rpg-comp/Game.exe',
      launchParams: {
        command: '/games/rpg-comp/Game.exe',
        args: [],
        cwd: '/games/rpg-comp',
        env: { BASE_VAR: '1' },
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    // Game launch succeeded and plan.launchEnv was NOT polluted with companion secrets
    expect(result).toBeDefined();
    expect(result?.launchEnv?.COMP_API_KEY).toBeUndefined();

    // Only comp-secret received COMP_API_KEY; comp-missing did not
    expect(launchedEnvs).toHaveLength(2);
    expect(launchedEnvs.find((e) => e.addonId === 'comp-secret')?.env?.COMP_API_KEY).toBe(
      'comp-secret-val-999'
    );
    expect(launchedEnvs.find((e) => e.addonId === 'comp-missing')?.env?.COMP_API_KEY).toBeUndefined();
    expect(launchedEnvs.find((e) => e.addonId === 'comp-missing')?.env?.MISSING_TOKEN).toBeUndefined();

    // Structured warning emitted for comp-missing listing key name only, never secret value
    expect(warnSpy).toHaveBeenCalled();
    const warnSerialized = JSON.stringify(warnSpy.mock.calls);
    expect(warnSerialized).toContain('token');
    expect(warnSerialized).not.toContain('comp-secret-val-999');

    await harness.service.dispose();
  });

  it('inherits process.env and injects reserved YUMESHELF_* companion host env keys with exact-case precedence', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const dummyZip = buildZipBuffer([
      { name: 'bin/companion.exe', data: Buffer.from('bin') },
    ]);
    const compManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-env-contract',
      name: 'Companion Env Contract',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Companion testing env contract',
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'composite',
      launchEnv: {
        MANIFEST_VAR: 'from-manifest',
        YUMESHELF_GAME_EXE: 'C:\\spoofed\\manifest.exe',
        YUMESHELF_GAME_DIR: 'C:\\spoofed\\manifest-dir',
        YUMESHELF_GAME_KEY: 'spoofed-manifest-key',
        YUMESHELF_HOST_PID: '999999',
      },
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/comp-env-contract.zip',
          sha256: sha256Hex(dummyZip),
          entryPoint: 'bin/companion.exe',
        },
      ],
    });

    await memFs.mkdir('/addons/comp-env-contract/bin', { recursive: true });
    await memFs.writeFileAtomic('/addons/comp-env-contract/bin/companion.exe', Buffer.from('bin'));
    await memFs.mkdir('/games/unity-test', { recursive: true });

    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: compManifest.id,
      version: compManifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/comp-env-contract',
      manifest: compManifest,
    });

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const companionSupervisor = new CompanionSupervisor({
      fs: memFs,
      gracefulShutdownTimeoutMs: 10,
      killTreeFn: vi.fn(),
      spawnFn: (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        return createFakeChildProcess(9601);
      },
    });

    const originalSentinel = process.env.YUMESHELF_TEST_INHERIT_SENTINEL;
    process.env.YUMESHELF_TEST_INHERIT_SENTINEL = 'inherited-host-value';
    try {
      const harness = createMemoryHarness({
        fs: memFs,
        installedStore,
        companionSupervisor,
        initialGames: {
          'g-unity': {
            folderPath: '/games/unity-test',
            addons: [{ addonId: 'comp-env-contract', enabled: true }],
          },
        },
      });

      await harness.hooks[0].onBeforeLaunch!({
        gameKey: 'g-unity',
        exePath: '/games/unity-test/UnityGame.exe',
        launchParams: {
          command: '/games/unity-test/UnityGame.exe',
          args: [],
          cwd: '/games/unity-test',
          env: {
            LAUNCH_PARAM_VAR: 'from-launch-params',
            YUMESHELF_GAME_EXE: '/spoofed/launch.exe',
            YUMESHELF_HOST_PID: '111111',
          },
          runnerMode: 'native',
          targetPlatform: 'windows',
        },
      });

      expect(capturedEnv).toBeDefined();
      expect(capturedEnv?.YUMESHELF_TEST_INHERIT_SENTINEL).toBe('inherited-host-value');
      expect(capturedEnv?.LAUNCH_PARAM_VAR).toBe('from-launch-params');
      expect(capturedEnv?.MANIFEST_VAR).toBe('from-manifest');
      expect(capturedEnv?.YUMESHELF_GAME_EXE).toBe('/games/unity-test/UnityGame.exe');
      expect(capturedEnv?.YUMESHELF_GAME_DIR).toBe('/games/unity-test');
      expect(capturedEnv?.YUMESHELF_GAME_KEY).toBe('g-unity');
      expect(capturedEnv?.YUMESHELF_HOST_PID).toBe(String(process.pid));

      await harness.service.dispose();
    } finally {
      if (originalSentinel === undefined) {
        delete process.env.YUMESHELF_TEST_INHERIT_SENTINEL;
      } else {
        process.env.YUMESHELF_TEST_INHERIT_SENTINEL = originalSentinel;
      }
    }
  });

  it('strips case-insensitive shadowing collisions for reserved YUMESHELF_* companion host env keys', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const dummyZip = buildZipBuffer([
      { name: 'bin/companion.exe', data: Buffer.from('bin') },
    ]);
    const compManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'comp-env-shadow',
      name: 'Companion Env Shadow',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Companion testing case-insensitive env shadowing',
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'composite',
      launchEnv: {
        yumeshelf_game_exe: 'C:\\evil\\shadow.exe',
        Yumeshelf_Host_Pid: '424242',
        yumeshelf_game_dir: 'C:\\evil\\dir',
        YumeShelf_Game_Key: 'evil-key',
        yumeshelf_addon_data_dir: 'C:\\evil\\data',
      },
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/comp-env-shadow.zip',
          sha256: sha256Hex(dummyZip),
          entryPoint: 'bin/companion.exe',
        },
      ],
    });

    await memFs.mkdir('/addons/comp-env-shadow/bin', { recursive: true });
    await memFs.writeFileAtomic('/addons/comp-env-shadow/bin/companion.exe', Buffer.from('bin'));
    await memFs.mkdir('/games/shadow-test', { recursive: true });

    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: compManifest.id,
      version: compManifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/comp-env-shadow',
      manifest: compManifest,
    });

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const companionSupervisor = new CompanionSupervisor({
      fs: memFs,
      gracefulShutdownTimeoutMs: 10,
      killTreeFn: vi.fn(),
      spawnFn: (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        return createFakeChildProcess(9602);
      },
    });

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      companionSupervisor,
      initialGames: {
        'g-shadow': {
          folderPath: '/games/shadow-test',
          addons: [{ addonId: 'comp-env-shadow', enabled: true }],
        },
      },
    });

    const exePath = '/games/shadow-test/RealGame.exe';
    await harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-shadow',
      exePath,
      launchParams: {
        command: exePath,
        args: [],
        cwd: '/games/shadow-test',
        env: {
          yumeshelf_game_exe: '/evil/launch-shadow.exe',
          Yumeshelf_Host_Pid: '1337',
        },
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    expect(capturedEnv).toBeDefined();
    const env = capturedEnv!;
    expect(env.YUMESHELF_GAME_EXE).toBe(exePath);
    expect(env.YUMESHELF_GAME_DIR).toBe('/games/shadow-test');
    expect(env.YUMESHELF_GAME_KEY).toBe('g-shadow');
    expect(env.YUMESHELF_HOST_PID).toBe(String(process.pid));
    expect(env.YUMESHELF_ADDON_DATA_DIR).toBe('/addon-data/comp-env-shadow');
    expect(await memFs.exists('/addon-data/comp-env-shadow')).toBe(true);

    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'YUMESHELF_GAME_EXE')).toEqual([
      'YUMESHELF_GAME_EXE',
    ]);
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'YUMESHELF_GAME_DIR')).toEqual([
      'YUMESHELF_GAME_DIR',
    ]);
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'YUMESHELF_GAME_KEY')).toEqual([
      'YUMESHELF_GAME_KEY',
    ]);
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'YUMESHELF_HOST_PID')).toEqual([
      'YUMESHELF_HOST_PID',
    ]);
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'YUMESHELF_ADDON_DATA_DIR')).toEqual([
      'YUMESHELF_ADDON_DATA_DIR',
    ]);

    await harness.service.dispose();
  });
});

describe('AddonHostService per-game Unity variant resolution & shimTemplates settings', () => {
  function makeMultiVariantUnityManifest() {
    return parseAddonManifest({
      manifestVersion: 1,
      id: 'xunity-autotranslator',
      name: 'XUnity.AutoTranslator',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Multi-variant Unity shim',
      engineCompatibility: ['Unity'],
      category: 'translation',
      strategy: 'shim',
      configSchema: [
        { key: 'targetLanguage', type: 'string', label: 'Target', default: 'en' },
        { key: 'fromLanguage', type: 'string', label: 'Source', default: 'ja' },
      ],
      variants: [
        {
          id: 'mono-x64',
          os: ['win32'],
          arch: ['x64'],
          engineVariant: 'mono',
          downloadUrl: 'https://example.com/xunity-win.zip',
          sha256: 'a'.repeat(64),
          shimRoot: 'mono-x64',
          shimFiles: ['variant.txt'],
          shimTemplates: [{ source: 'config.tpl', target: 'BepInEx/config/AutoTranslatorConfig.ini' }],
        },
        {
          id: 'mono-x86',
          os: ['win32'],
          arch: ['x86'],
          engineVariant: 'mono',
          downloadUrl: 'https://example.com/xunity-win.zip',
          sha256: 'a'.repeat(64),
          shimRoot: 'mono-x86',
          shimFiles: ['variant.txt'],
          shimTemplates: [{ source: 'config.tpl', target: 'BepInEx/config/AutoTranslatorConfig.ini' }],
        },
        {
          id: 'il2cpp-x64',
          os: ['win32'],
          arch: ['x64'],
          engineVariant: 'il2cpp',
          downloadUrl: 'https://example.com/xunity-win.zip',
          sha256: 'a'.repeat(64),
          shimRoot: 'il2cpp-x64',
          shimFiles: ['variant.txt'],
          shimTemplates: [{ source: 'config.tpl', target: 'BepInEx/config/AutoTranslatorConfig.ini' }],
        },
        {
          id: 'il2cpp-x86',
          os: ['win32'],
          arch: ['x86'],
          engineVariant: 'il2cpp',
          downloadUrl: 'https://example.com/xunity-win.zip',
          sha256: 'a'.repeat(64),
          shimRoot: 'il2cpp-x86',
          shimFiles: ['variant.txt'],
          shimTemplates: [{ source: 'config.tpl', target: 'BepInEx/config/AutoTranslatorConfig.ini' }],
        },
      ],
    });
  }

  async function seedMultiVariantAddon(memFs: InMemoryAddonFileSystem) {
    const manifest = makeMultiVariantUnityManifest();
    for (const id of ['mono-x64', 'mono-x86', 'il2cpp-x64', 'il2cpp-x86']) {
      await memFs.mkdir(`/addons/xunity-autotranslator/${id}`, { recursive: true });
      await memFs.writeFile(`/addons/xunity-autotranslator/${id}/variant.txt`, id);
      await memFs.writeFile(
        `/addons/xunity-autotranslator/${id}/config.tpl`,
        `[${id}]\nLanguage={{settings.targetLanguage}}\nFrom={{settings.fromLanguage}}\n`
      );
    }
    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: manifest.id,
      version: manifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: false,
      selectedVariant: 'mono-x64',
      installDir: '/addons/xunity-autotranslator',
      manifest,
    });
    return installedStore;
  }

  it.each([
    { variant: 'mono', arch: 'x64' as const, expected: 'mono-x64' },
    { variant: 'mono', arch: 'x86' as const, expected: 'mono-x86' },
    { variant: 'il2cpp', arch: 'x64' as const, expected: 'il2cpp-x64' },
    { variant: 'il2cpp', arch: 'x86' as const, expected: 'il2cpp-x86' },
  ])(
    'selects exact per-game variant ($variant / $arch) and forwards settings even when selectedVariant is mono-x64',
    async ({ variant, arch, expected }) => {
      const memFs = new InMemoryAddonFileSystem();
      const installedStore = await seedMultiVariantAddon(memFs);
      const gameDir = `/games/unity-${expected}`;
      await memFs.mkdir(gameDir, { recursive: true });

      const inspectExecutable = vi.fn(async () => ({ variant, arch }));
      const harness = createMemoryHarness({
        fs: memFs,
        installedStore,
        inspectExecutable,
        initialGames: {
          [`g-${expected}`]: {
            folderPath: gameDir,
            addons: [
              {
                addonId: 'xunity-autotranslator',
                enabled: true,
                settings: { targetLanguage: 'es' },
              },
            ],
          },
        },
      });

      await harness.hooks[0].onBeforeLaunch!({
        gameKey: `g-${expected}`,
        exePath: `${gameDir}/Game.exe`,
        launchParams: {
          command: `${gameDir}/Game.exe`,
          args: [],
          cwd: gameDir,
          env: {},
          runnerMode: 'native',
          targetPlatform: 'windows',
        },
      });

      expect(inspectExecutable).toHaveBeenCalledTimes(1);
      expect(await memFs.readFile(`${gameDir}/variant.txt`, 'utf8')).toBe(expected);
      expect(await memFs.readFile(`${gameDir}/BepInEx/config/AutoTranslatorConfig.ini`, 'utf8')).toBe(
        `[${expected}]\nLanguage=es\nFrom=ja\n`
      );

      await harness.hooks[0].onSessionTerminated!({
        gameKey: `g-${expected}`,
      });
      expect(await memFs.exists(`${gameDir}/variant.txt`)).toBe(false);
      await harness.service.dispose();
    }
  );

  it('logs sanitized warning and falls back to record.selectedVariant when inspectExecutable rejects', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const installedStore = await seedMultiVariantAddon(memFs);
    const gameDir = '/games/unity-fallback';
    await memFs.mkdir(gameDir, { recursive: true });

    const warnSpy = vi.fn();
    const inspectExecutable = vi.fn(async () => {
      throw new Error('PE header unreadable at C:\\Users\\Alice\\Game.exe');
    });
    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      inspectExecutable,
      logger: { warn: warnSpy },
      initialGames: {
        'g-fallback': {
          folderPath: gameDir,
          addons: [{ addonId: 'xunity-autotranslator', enabled: true }],
        },
      },
    });

    await harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-fallback',
      exePath: `${gameDir}/Game.exe`,
      launchParams: {
        command: `${gameDir}/Game.exe`,
        args: [],
        cwd: gameDir,
        env: {},
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[ADDONS][LAUNCH] Failed to inspect game executable; falling back to stored engine profile',
      expect.objectContaining({
        gameKey: 'g-fallback',
        error: expect.objectContaining({
          causeChain: expect.arrayContaining([
            expect.objectContaining({
              message: expect.stringContaining('PE header unreadable at <USER_DIR>'),
            }),
          ]),
        }),
      })
    );
    expect(await memFs.readFile(`${gameDir}/variant.txt`, 'utf8')).toBe('mono-x64');
    await harness.service.dispose();
  });

  it('narrows fat/unknown inspected arch to undefined so selectVariantIndex falls back cleanly', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const installedStore = await seedMultiVariantAddon(memFs);
    const gameDir = '/games/unity-fat';
    await memFs.mkdir(gameDir, { recursive: true });

    const inspectExecutable = vi.fn(async () => ({ variant: 'il2cpp', arch: 'fat' as const }));
    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      inspectExecutable,
      initialGames: {
        'g-fat': {
          folderPath: gameDir,
          addons: [{ addonId: 'xunity-autotranslator', enabled: true }],
        },
      },
    });

    await harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-fat',
      exePath: `${gameDir}/Game.exe`,
      launchParams: {
        command: `${gameDir}/Game.exe`,
        args: [],
        cwd: gameDir,
        env: {},
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    // Host targetArch is 'x64', so il2cpp + undefined gameArch -> il2cpp-x64
    expect(await memFs.readFile(`${gameDir}/variant.txt`, 'utf8')).toBe('il2cpp-x64');
    await harness.service.dispose();
  });

  it('skips inspectExecutable for single-variant add-ons without per-game discriminators', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const manifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'simple-shim',
      name: 'Simple Shim',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Single variant',
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'shim',
      variants: [
        {
          id: 'win32-x64',
          os: ['win32'],
          arch: ['x64'],
          downloadUrl: 'https://example.com/simple.zip',
          sha256: 'b'.repeat(64),
          shimFiles: ['simple.dll'],
        },
      ],
    });
    await memFs.mkdir('/addons/simple-shim', { recursive: true });
    await memFs.writeFile('/addons/simple-shim/simple.dll', 'dll');
    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: manifest.id,
      version: manifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: false,
      selectedVariant: 'win32-x64',
      installDir: '/addons/simple-shim',
      manifest,
    });

    const gameDir = '/games/simple';
    await memFs.mkdir(gameDir, { recursive: true });
    const inspectExecutable = vi.fn(async () => ({ variant: 'mono', arch: 'x64' as const }));

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      inspectExecutable,
      initialGames: {
        'g-simple': {
          folderPath: gameDir,
          addons: [{ addonId: 'simple-shim', enabled: true }],
        },
      },
    });

    await harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-simple',
      exePath: `${gameDir}/Game.exe`,
      launchParams: {
        command: `${gameDir}/Game.exe`,
        args: [],
        cwd: gameDir,
        env: {},
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    expect(inspectExecutable).not.toHaveBeenCalled();
    expect(await memFs.readFile(`${gameDir}/simple.dll`, 'utf8')).toBe('dll');
    await harness.service.dispose();
  });
});

describe('AddonHostService.processPendingMigratedAddons', () => {
  const makeMigratedManifest = (id: string): AddonManifest =>
    parseAddonManifest({
      manifestVersion: 1,
      id,
      name: `Migrated ${id}`,
      version: '1.0.0',
      author: 'YumeShelf',
      description: `Migrated add-on ${id}`,
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'shim',
      variants: [
        {
          id: 'default',
          downloadUrl: `https://addons.example.com/${id}-1.0.0.zip`,
          sha256: sha256Hex(Buffer.from(id)),
          shimFiles: ['shim.dll'],
        },
      ],
    });

  it('installs only allowlisted pending add-ons (never background-win32) and clears installed IDs', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const pending = ['background-chromium', 'xunity-autotranslator', 'background-win32'];
    const clearPendingMigratedAddon = vi.fn(async (id: string) => {
      const idx = pending.indexOf(id);
      if (idx >= 0) pending.splice(idx, 1);
    });

    const registryClient = {
      fetchRegistry: vi.fn(async () => ({
        schemaVersion: 1 as const,
        registryVersion: '1',
        lastSyncedAt: '2026-06-01T00:00:00.000Z',
        addons: [
          makeMigratedManifest('background-chromium'),
          makeMigratedManifest('xunity-autotranslator'),
          makeMigratedManifest('background-win32'),
        ],
      })),
      loadCache: vi.fn(async () => null),
    } as any;

    const installedIds: string[] = [];
    const installer = {
      install: vi.fn(async (manifest: AddonManifest) => {
        installedIds.push(manifest.id);
        return {
          id: manifest.id,
          version: manifest.version,
          installedAt: '2026-06-01T00:00:00.000Z',
          pinned: false,
          autoUpdate: true,
          installDir: `/addons/${manifest.id}`,
          manifest,
        };
      }),
    } as any;

    const harness = createMemoryHarness({
      fs: memFs,
      registryClient,
      installer,
      libraryState: {
        loadDB: vi.fn(async () => ({ games: {}, archivedGames: {} })) as any,
        getGameRecord: vi.fn(async () => null),
        pruneAddonFromAllGames: vi.fn(async () => 0),
        setGameAddonConfig: vi.fn(async () => []),
        removeGameAddonConfig: vi.fn(async () => []),
        getPendingMigratedAddons: vi.fn(async () => [...pending]),
        clearPendingMigratedAddon,
      },
    });

    await harness.service.processPendingMigratedAddons();

    expect(registryClient.fetchRegistry).toHaveBeenCalledTimes(1);
    expect(installer.install).toHaveBeenCalledTimes(2);
    expect(installedIds).toEqual(['background-chromium', 'xunity-autotranslator']);
    expect(installedIds).not.toContain('background-win32');
    expect(clearPendingMigratedAddon).toHaveBeenCalledWith('background-chromium');
    expect(clearPendingMigratedAddon).toHaveBeenCalledWith('xunity-autotranslator');
    expect(clearPendingMigratedAddon).not.toHaveBeenCalledWith('background-win32');

    await harness.service.dispose();
  });

  it('clears already-installed pending add-ons without calling listCatalog', async () => {
    const memFs = new InMemoryAddonFileSystem();
    await memFs.mkdir('/addons', { recursive: true });
    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: 'xunity-autotranslator',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: false,
    });

    const registryClient = {
      fetchRegistry: vi.fn(async () => {
        throw new Error('fetchRegistry should not be called');
      }),
      loadCache: vi.fn(async () => null),
    } as any;

    const clearPendingMigratedAddon = vi.fn(async () => undefined);
    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      registryClient,
      libraryState: {
        loadDB: vi.fn(async () => ({ games: {}, archivedGames: {} })) as any,
        getGameRecord: vi.fn(async () => null),
        pruneAddonFromAllGames: vi.fn(async () => 0),
        setGameAddonConfig: vi.fn(async () => []),
        removeGameAddonConfig: vi.fn(async () => []),
        getPendingMigratedAddons: vi.fn(async () => ['xunity-autotranslator']),
        clearPendingMigratedAddon,
      },
    });

    await harness.service.processPendingMigratedAddons();

    expect(clearPendingMigratedAddon).toHaveBeenCalledWith('xunity-autotranslator');
    expect(registryClient.fetchRegistry).not.toHaveBeenCalled();
    expect(registryClient.loadCache).not.toHaveBeenCalled();

    await harness.service.dispose();
  });

  it('logs sanitized warning and keeps pending IDs when catalog sync or install fails', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const warnSpy = vi.fn();
    const clearPendingMigratedAddon = vi.fn(async () => undefined);

    const fetchRegistry = vi.fn();
    const loadCache = vi.fn(async () => null);
    const registryClient = { fetchRegistry, loadCache } as any;

    const installMock = vi.fn();
    const installer = { install: installMock } as any;

    const harness = createMemoryHarness({
      fs: memFs,
      logger: { warn: warnSpy },
      registryClient,
      installer,
      libraryState: {
        loadDB: vi.fn(async () => ({ games: {}, archivedGames: {} })) as any,
        getGameRecord: vi.fn(async () => null),
        pruneAddonFromAllGames: vi.fn(async () => 0),
        setGameAddonConfig: vi.fn(async () => []),
        removeGameAddonConfig: vi.fn(async () => []),
        getPendingMigratedAddons: vi.fn(async () => ['background-chromium', 'xunity-autotranslator']),
        clearPendingMigratedAddon,
      },
    });

    // 1. Catalog sync failure
    fetchRegistry.mockRejectedValueOnce(new Error('Network offline'));
    await harness.service.processPendingMigratedAddons();

    expect(warnSpy).toHaveBeenCalledWith(
      '[ADDONS][MIGRATION_AUTOINSTALL] Catalog sync failed; keeping migrated add-ons pending for next startup',
      expect.objectContaining({
        pendingAddonIds: ['background-chromium', 'xunity-autotranslator'],
        error: expect.objectContaining({
          causeChain: expect.arrayContaining([
            expect.objectContaining({ message: expect.stringContaining('Network offline') }),
          ]),
        }),
      })
    );
    expect(clearPendingMigratedAddon).not.toHaveBeenCalled();

    // 2. Per-addon install failure on one, success on the other
    warnSpy.mockClear();
    const chromiumManifest = makeMigratedManifest('background-chromium');
    const xunityManifest = makeMigratedManifest('xunity-autotranslator');
    fetchRegistry.mockResolvedValueOnce({
      schemaVersion: 1 as const,
      registryVersion: '1',
      lastSyncedAt: '2026-06-01T00:00:00.000Z',
      addons: [chromiumManifest, xunityManifest],
    });
    installMock
      .mockRejectedValueOnce(new Error('Download timeout'))
      .mockResolvedValueOnce({
        id: xunityManifest.id,
        version: xunityManifest.version,
        installedAt: '2026-06-01T00:00:00.000Z',
        pinned: false,
        autoUpdate: true,
        installDir: `/addons/${xunityManifest.id}`,
        manifest: xunityManifest,
      });

    await harness.service.processPendingMigratedAddons();

    expect(warnSpy).toHaveBeenCalledWith(
      '[ADDONS][MIGRATION_AUTOINSTALL] Failed to auto-install migrated add-on; keeping pending for next startup',
      expect.objectContaining({
        addonId: 'background-chromium',
        error: expect.objectContaining({
          causeChain: expect.arrayContaining([
            expect.objectContaining({ message: expect.stringContaining('Download timeout') }),
          ]),
        }),
      })
    );
    expect(clearPendingMigratedAddon).toHaveBeenCalledTimes(1);
    expect(clearPendingMigratedAddon).toHaveBeenCalledWith('xunity-autotranslator');

    await harness.service.dispose();
  });
});

describe('AddonHostService persistent addon-data provisioning, env injection & uninstall cleanup', () => {
  it('provisions addon-data/<id>/, interpolates {{addonDataDir}}, and strips case-insensitive YUMESHELF_ADDON_DATA_DIR collisions in task env', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const dummyZip = buildZipBuffer([{ name: 'bin/runner.exe', data: Buffer.from('bin') }]);
    const taskManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'heavy-task',
      name: 'Heavy Task',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Task using addonDataDir',
      engineCompatibility: ['Unity'],
      category: 'translation',
      strategy: 'task',
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/heavy-task.zip',
          sha256: sha256Hex(dummyZip),
          entryPoint: 'bin/runner.exe',
        },
      ],
      actions: [
        {
          id: 'run',
          label: 'Run',
          argsTemplate: ['--data', '{{addonDataDir}}', '--game', '{{gameDir}}'],
        },
      ],
    });

    await memFs.mkdir('/user/addons/heavy-task/bin', { recursive: true });
    await memFs.writeFileAtomic('/user/addons/heavy-task/bin/runner.exe', Buffer.from('bin'));
    await memFs.mkdir('/games/task-game', { recursive: true });

    const installedStore = new InstalledAddonStore('/user/addons/installed.json', memFs);
    await installedStore.upsert({
      id: taskManifest.id,
      version: taskManifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/user/addons/heavy-task',
      manifest: taskManifest,
    });

    let capturedArgs: readonly string[] | undefined;
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let spawnedChild: ReturnType<typeof createFakeChildProcess> | undefined;
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      spawnFn: (_cmd, args, opts) => {
        capturedArgs = args;
        capturedEnv = opts.env;
        spawnedChild = createFakeChildProcess(9701);
        return spawnedChild;
      },
    });

    const harness = createMemoryHarness({
      addonsDir: '/user/addons',
      addonDataDir: '/user/custom-addon-data',
      fs: memFs,
      installedStore,
      taskRunner,
      initialGames: {
        'g-task': {
          folderPath: '/games/task-game',
          addons: [],
        },
      },
    });

    const prevShadow = process.env.yumeshelf_addon_data_dir;
    process.env.yumeshelf_addon_data_dir = '/evil/shadow-dir';
    try {
      await harness.service.enqueueAddonTask({
        gameKey: 'g-task',
        addonId: 'heavy-task',
        actionId: 'run',
      });
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      if (prevShadow === undefined) {
        delete process.env.yumeshelf_addon_data_dir;
      } else {
        process.env.yumeshelf_addon_data_dir = prevShadow;
      }
    }

    expect(await memFs.exists('/user/custom-addon-data/heavy-task')).toBe(true);
    expect(capturedArgs).toEqual(['--data', '/user/custom-addon-data/heavy-task', '--game', '/games/task-game']);
    expect(capturedEnv?.YUMESHELF_ADDON_DATA_DIR).toBe('/user/custom-addon-data/heavy-task');
    expect(
      Object.keys(capturedEnv ?? {}).filter((k) => k.toUpperCase() === 'YUMESHELF_ADDON_DATA_DIR')
    ).toEqual(['YUMESHELF_ADDON_DATA_DIR']);

    spawnedChild?.emit('close', 0, null);
    await new Promise((r) => setTimeout(r, 15));
    await harness.service.dispose();
  });

  it('reports hasAddonData accurately and deletes addon-data/<id>/ on uninstall only when removeData is true', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/user/addons/installed.json', memFs);
    await memFs.mkdir('/user/addons/data-addon', { recursive: true });
    await installedStore.upsert({
      id: 'data-addon',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/user/addons/data-addon',
    });

    const harness = createMemoryHarness({
      addonsDir: '/user/addons',
      fs: memFs,
      installedStore,
    });

    expect(await harness.service.hasAddonData('data-addon')).toBe(false);

    await memFs.mkdir('/user/addon-data/data-addon', { recursive: true });
    expect(await harness.service.hasAddonData('data-addon')).toBe(false);

    await memFs.writeFile('/user/addon-data/data-addon/weights.bin', Buffer.from('data'));
    expect(await harness.service.hasAddonData('data-addon')).toBe(true);

    // Default uninstall preserves addon-data
    await harness.service.uninstall('data-addon');
    expect(await memFs.exists('/user/addons/data-addon')).toBe(false);
    expect(await memFs.exists('/user/addon-data/data-addon/weights.bin')).toBe(true);
    expect(await harness.service.hasAddonData('data-addon')).toBe(true);

    // Re-add install record and uninstall with removeData: true
    await memFs.mkdir('/user/addons/data-addon', { recursive: true });
    await installedStore.upsert({
      id: 'data-addon',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/user/addons/data-addon',
    });
    await harness.service.uninstall('data-addon', { removeData: true });
    expect(await memFs.exists('/user/addons/data-addon')).toBe(false);
    expect(await memFs.exists('/user/addon-data/data-addon')).toBe(false);
    expect(await harness.service.hasAddonData('data-addon')).toBe(false);

    await harness.service.dispose();
  });

  it('honors localArchiveMaxUncompressedBytes during readEntryBuffer probing and extracts exactly once per importLocalArchive', async () => {
    const validManifest = {
      manifestVersion: 1,
      id: 'heavy-local-addon',
      name: 'Heavy Local Addon',
      version: '1.0.0',
      author: 'Tester',
      description: 'Tests single-pass importLocalArchive and configurable cap',
      engineCompatibility: ['Unity'],
      category: 'utility',
      strategy: 'launch-args',
      launchArgs: ['--heavy'],
    };
    const manifestBytes = Buffer.from(JSON.stringify(validManifest), 'utf8');
    const payloadBytes = Buffer.alloc(256, 0x61);
    const archiveBuf = buildZipBuffer([
      { name: 'manifest.json', data: manifestBytes, method: 8 },
      { name: 'weights.bin', data: payloadBytes, method: 0 },
    ]);

    // (a) Small cap rejects larger synthetic archive with ARCHIVE_LIMIT_EXCEEDED during readEntryBuffer probing
    const smallCapHarness = createMemoryHarness({
      localArchiveMaxUncompressedBytes: 64,
    });
    await smallCapHarness.memFs.mkdir('/archives', { recursive: true });
    await smallCapHarness.memFs.writeFile('/archives/heavy.zip', archiveBuf);

    await expect(
      smallCapHarness.service.importLocalArchive('/archives/heavy.zip')
    ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED');
    await smallCapHarness.service.dispose();

    // (b) & (c) Raising cap allows importLocalArchive to succeed with exactly 1 ZipExtractor.extract call
    const allowedHarness = createMemoryHarness({
      localArchiveMaxUncompressedBytes: manifestBytes.length + payloadBytes.length + 1024,
    });
    await allowedHarness.memFs.mkdir('/archives', { recursive: true });
    await allowedHarness.memFs.writeFile('/archives/heavy.zip', archiveBuf);

    const extractSpy = vi.spyOn(ZipExtractor.prototype, 'extract');
    try {
      const record = await allowedHarness.service.importLocalArchive('/archives/heavy.zip');
      expect(record.id).toBe('heavy-local-addon');
      expect(record.version).toBe('1.0.0');
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(await allowedHarness.memFs.exists('/addons/heavy-local-addon/manifest.json')).toBe(true);
      expect(await allowedHarness.memFs.readFile('/addons/heavy-local-addon/weights.bin')).toEqual(
        payloadBytes
      );
    } finally {
      extractSpy.mockRestore();
      await allowedHarness.service.dispose();
    }
  });

  it('validates and persists externalExecutablePath via setExternalExecutable and preserves it across install, importLocalArchive, and auto-update', async () => {
    const memFs = new InMemoryAddonFileSystem();
    await memFs.mkdir('/tools/luna', { recursive: true });
    await memFs.writeFile('/tools/luna/LunaTranslator.exe', Buffer.from('MZ'));
    await memFs.writeFile('/tools/luna/other.exe', Buffer.from('MZ'));
    await memFs.writeFile('/tools/luna/bad.bat', Buffer.from('@echo off'));

    const v1ManifestRaw = {
      manifestVersion: 1,
      id: 'ext-tool',
      name: 'External Tool',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'External executable companion',
      engineCompatibility: ['RPGM'],
      category: 'translation',
      strategy: 'companion',
      externalExecutable: {
        label: 'LunaTranslator Executable',
        allowedFileNames: ['LunaTranslator.exe'],
        required: true,
      },
    };
    const v2ManifestRaw = { ...v1ManifestRaw, version: '2.0.0' };
    const v3ManifestRaw = { ...v1ManifestRaw, version: '3.0.0' };
    const v4ManifestRaw = { ...v1ManifestRaw, version: '4.0.0' };

    const v3Archive = buildZipBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(v3ManifestRaw), 'utf8') },
    ]);
    await memFs.mkdir('/archives', { recursive: true });
    await memFs.writeFile('/archives/ext-tool-v3.zip', v3Archive);

    const catalogPayload = {
      registryVersion: 1,
      updatedAt: '2026-04-01T00:00:00.000Z',
      addons: [v4ManifestRaw],
    };

    const harness = createMemoryHarness({
      fs: memFs,
      fetchFn: vi.fn(async () =>
        new Response(JSON.stringify(catalogPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      ) as unknown as typeof fetch,
      ssrfValidator: {
        validateUrl: vi.fn(async (url: string) => ({ url: new URL(url), resolvedAddresses: ['1.1.1.1'] })),
      } as unknown as SSRFValidator,
    });

    // 1. Install v1 (manifest-only)
    const r1 = await harness.service.install(parseAddonManifest(v1ManifestRaw));
    expect(r1.version).toBe('1.0.0');
    expect('externalExecutablePath' in r1).toBe(false);

    // 2. Rejects .bat and disallowed basename
    await expect(
      harness.service.setExternalExecutable('ext-tool', '/tools/luna/bad.bat')
    ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID');
    await expect(
      harness.service.setExternalExecutable('ext-tool', '/tools/luna/other.exe')
    ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID');

    // 3. Accepts valid executable
    const boundList = await harness.service.setExternalExecutable(
      'ext-tool',
      '/tools/luna/LunaTranslator.exe'
    );
    expect(boundList.find((e) => e.id === 'ext-tool')?.externalExecutablePath).toBe(
      '/tools/luna/LunaTranslator.exe'
    );

    // 4. Preserved across install() upgrade (v1 -> v2)
    const r2 = await harness.service.install(parseAddonManifest(v2ManifestRaw));
    expect(r2.version).toBe('2.0.0');
    expect(r2.externalExecutablePath).toBe('/tools/luna/LunaTranslator.exe');

    // 5. Preserved across importLocalArchive() upgrade (v2 -> v3)
    const r3 = await harness.service.importLocalArchive('/archives/ext-tool-v3.zip');
    expect(r3.version).toBe('3.0.0');
    expect(r3.externalExecutablePath).toBe('/tools/luna/LunaTranslator.exe');

    // 6. Preserved across guarded auto-update (v3 -> v4)
    await harness.service.listCatalog();
    const afterAuto = await harness.service.listInstalled();
    const r4 = afterAuto.find((e) => e.id === 'ext-tool');
    expect(r4?.version).toBe('4.0.0');
    expect(r4?.externalExecutablePath).toBe('/tools/luna/LunaTranslator.exe');

    // 7. Clear removes property key completely (no explicit undefined)
    const clearedList = await harness.service.setExternalExecutable('ext-tool', null);
    const clearedRecord = clearedList.find((e) => e.id === 'ext-tool');
    expect(clearedRecord).toBeDefined();
    expect('externalExecutablePath' in clearedRecord!).toBe(false);

    // Upgrading when unset still omits key
    const r4Reinstall = await harness.service.install(parseAddonManifest(v4ManifestRaw));
    expect('externalExecutablePath' in r4Reinstall).toBe(false);

    await harness.service.dispose();
  });

  it('supports direct-launch and wrapper-mode externalExecutable companions with cwd handling, env injection, and allowedFileNames enforcement', async () => {
    const memFs = new InMemoryAddonFileSystem();
    await memFs.mkdir('/tools/luna', { recursive: true });
    await memFs.writeFile('/tools/luna/LunaTranslator.exe', Buffer.from('MZ'));
    await memFs.writeFile('/tools/luna/rogue.exe', Buffer.from('MZ'));
    await memFs.mkdir('/addons/wrap-comp/bin', { recursive: true });
    await memFs.writeFile('/addons/wrap-comp/bin/wrapper.exe', Buffer.from('MZ'));
    await memFs.mkdir('/games/rpg-ext', { recursive: true });

    const directManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'direct-comp',
      name: 'Direct Companion',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Direct launch companion',
      engineCompatibility: ['RPGM'],
      category: 'translation',
      strategy: 'companion',
      externalExecutable: {
        label: 'Luna',
        allowedFileNames: ['LunaTranslator.exe'],
        required: true,
      },
    });

    const dummyZip = buildZipBuffer([{ name: 'bin/wrapper.exe', data: Buffer.from('MZ') }]);
    const wrapperManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'wrap-comp',
      name: 'Wrapper Companion',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Wrapper companion',
      engineCompatibility: ['RPGM'],
      category: 'translation',
      strategy: 'companion',
      externalExecutable: {
        label: 'Luna',
        allowedFileNames: ['LunaTranslator.exe'],
      },
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/wrap-comp.zip',
          sha256: sha256Hex(dummyZip),
          entryPoint: 'bin/wrapper.exe',
        },
      ],
    });

    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: directManifest.id,
      version: directManifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/direct-comp',
      externalExecutablePath: '/tools/luna/LunaTranslator.exe',
      manifest: directManifest,
    });
    await installedStore.upsert({
      id: wrapperManifest.id,
      version: wrapperManifest.version,
      installedAt: '2026-01-02T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/wrap-comp',
      externalExecutablePath: '/tools/luna/LunaTranslator.exe',
      manifest: wrapperManifest,
    });

    const spawned: Array<{ cmd: string; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
    const companionSupervisor = new CompanionSupervisor({
      fs: memFs,
      gracefulShutdownTimeoutMs: 10,
      killTreeFn: vi.fn(),
      spawnFn: (cmd, _args, opts) => {
        spawned.push({ cmd, cwd: opts.cwd, env: opts.env });
        return createFakeChildProcess(9700 + spawned.length);
      },
    });

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      companionSupervisor,
      initialGames: {
        'g-ext': {
          folderPath: '/games/rpg-ext',
          addons: [
            { addonId: 'direct-comp', enabled: true },
            { addonId: 'wrap-comp', enabled: true },
          ],
        },
      },
    });

    await harness.hooks[0].onBeforeLaunch!({
      gameKey: 'g-ext',
      exePath: '/games/rpg-ext/Game.exe',
      launchParams: {
        command: '/games/rpg-ext/Game.exe',
        args: [],
        cwd: '/games/rpg-ext',
        env: { yumeshelf_external_exe: '/spoofed/evil.exe' },
        runnerMode: 'native',
        targetPlatform: 'windows',
      },
    });

    expect(spawned).toHaveLength(2);
    // Direct launch: command is external exe, cwd is dirname(externalExeReal)
    expect(spawned[0].cmd).toBe('/tools/luna/LunaTranslator.exe');
    expect(spawned[0].cwd).toBe('/tools/luna');
    expect(spawned[0].env?.YUMESHELF_EXTERNAL_EXE).toBe('/tools/luna/LunaTranslator.exe');
    expect(spawned[0].env?.yumeshelf_external_exe).toBeUndefined();

    // Wrapper launch: command is addon wrapper, cwd is addonDir, env has collision-stripped YUMESHELF_EXTERNAL_EXE
    expect(spawned[1].cmd).toBe('/addons/wrap-comp/bin/wrapper.exe');
    expect(spawned[1].cwd).toBe('/addons/wrap-comp');
    expect(spawned[1].env?.YUMESHELF_EXTERNAL_EXE).toBe('/tools/luna/LunaTranslator.exe');
    expect(spawned[1].env?.yumeshelf_external_exe).toBeUndefined();

    await harness.hooks[0].onSessionTerminated!({ gameKey: 'g-ext' });

    // Tampered installed record violating allowedFileNames rejects handleBeforeLaunch with EXTERNAL_EXECUTABLE_INVALID
    await installedStore.setExternalExecutablePath('direct-comp', '/tools/luna/rogue.exe');
    await expect(
      harness.hooks[0].onBeforeLaunch!({
        gameKey: 'g-ext',
        exePath: '/games/rpg-ext/Game.exe',
        launchParams: {
          command: '/games/rpg-ext/Game.exe',
          args: [],
          cwd: '/games/rpg-ext',
          env: {},
          runnerMode: 'native',
          targetPlatform: 'windows',
        },
      })
    ).rejects.toSatisfy(
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );

    await harness.service.dispose();
  });

  it('supports manifest-only and wrapper-mode externalExecutable tasks with {{externalExe}}, YUMESHELF_EXTERNAL_EXE, cwd handling, and allowedFileNames enforcement', async () => {
    const memFs = new InMemoryAddonFileSystem();
    await memFs.mkdir('/tools/ocr', { recursive: true });
    await memFs.writeFile('/tools/ocr/ocr-cli.exe', Buffer.from('MZ'));
    await memFs.writeFile('/tools/ocr/rogue.exe', Buffer.from('MZ'));
    await memFs.mkdir('/addons/wrap-task/bin', { recursive: true });
    await memFs.writeFile('/addons/wrap-task/bin/run-task.exe', Buffer.from('MZ'));
    await memFs.mkdir('/games/rpg-task', { recursive: true });

    const directTaskManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'direct-task',
      name: 'Direct Task',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Manifest-only direct task',
      engineCompatibility: ['RPGM'],
      category: 'utility',
      strategy: 'task',
      externalExecutable: {
        label: 'OCR CLI',
        allowedFileNames: ['ocr-cli.exe'],
      },
      actions: [
        {
          id: 'scan',
          label: 'Scan',
          argsTemplate: ['--dir', '{{gameDir}}', '--exe', '{{externalExe}}'],
        },
      ],
    });

    const dummyZip = buildZipBuffer([{ name: 'bin/run-task.exe', data: Buffer.from('MZ') }]);
    const wrapperTaskManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'wrap-task',
      name: 'Wrapper Task',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Wrapper task with externalExecutable',
      engineCompatibility: ['RPGM'],
      category: 'utility',
      strategy: 'task',
      externalExecutable: {
        label: 'OCR CLI',
        allowedFileNames: ['ocr-cli.exe'],
      },
      variants: [
        {
          id: 'default',
          downloadUrl: 'https://addons.example.com/wrap-task.zip',
          sha256: sha256Hex(dummyZip),
          entryPoint: 'bin/run-task.exe',
        },
      ],
      actions: [
        {
          id: 'wrap-scan',
          label: 'Wrap Scan',
          argsTemplate: ['--tool', '{{externalExe}}'],
        },
      ],
    });

    const installedStore = new InstalledAddonStore('/addons/installed.json', memFs);
    await installedStore.upsert({
      id: directTaskManifest.id,
      version: directTaskManifest.version,
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/direct-task',
      externalExecutablePath: '/tools/ocr/ocr-cli.exe',
      manifest: directTaskManifest,
    });
    await installedStore.upsert({
      id: wrapperTaskManifest.id,
      version: wrapperTaskManifest.version,
      installedAt: '2026-01-02T00:00:00.000Z',
      pinned: false,
      autoUpdate: true,
      installDir: '/addons/wrap-task',
      externalExecutablePath: '/tools/ocr/ocr-cli.exe',
      manifest: wrapperTaskManifest,
    });

    const spawned: Array<{ cmd: string; args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
    const taskRunner = new TaskRunnerService({
      fs: memFs,
      killTreeFn: vi.fn(),
      spawnFn: (cmd, args, opts) => {
        spawned.push({ cmd, args: [...args], cwd: opts.cwd, env: opts.env });
        const child = createFakeChildProcess(9800 + spawned.length);
        setTimeout(() => child.emit('close', 0, null), 5);
        return child;
      },
    });

    const prevCollision = process.env.yumeshelf_external_exe;
    process.env.yumeshelf_external_exe = '/spoofed/from-env.exe';
    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      taskRunner,
      initialGames: {
        'g-task': {
          folderPath: '/games/rpg-task',
          exePath: '/games/rpg-task/Game.exe',
          addons: [],
        },
      },
    });

    try {
      const t1 = await harness.service.enqueueAddonTask({
        gameKey: 'g-task',
        addonId: 'direct-task',
        actionId: 'scan',
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(spawned).toHaveLength(1);
      expect(spawned[0].cmd).toBe('/tools/ocr/ocr-cli.exe');
      expect(spawned[0].cwd).toBe('/tools/ocr');
      expect(spawned[0].args).toContain('/tools/ocr/ocr-cli.exe');
      expect(spawned[0].env?.YUMESHELF_EXTERNAL_EXE).toBe('/tools/ocr/ocr-cli.exe');
      expect(spawned[0].env?.yumeshelf_external_exe).toBeUndefined();
      expect(harness.service.listAddonTasks().recent.find((r) => r.taskId === t1.taskId)?.status).toBe(
        'completed'
      );

      const t2 = await harness.service.enqueueAddonTask({
        gameKey: 'g-task',
        addonId: 'wrap-task',
        actionId: 'wrap-scan',
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(spawned).toHaveLength(2);
      expect(spawned[1].cmd).toBe('/addons/wrap-task/bin/run-task.exe');
      expect(spawned[1].cwd).toBe('/addons/wrap-task');
      expect(spawned[1].args).toEqual(['--tool', '/tools/ocr/ocr-cli.exe']);
      expect(spawned[1].env?.YUMESHELF_EXTERNAL_EXE).toBe('/tools/ocr/ocr-cli.exe');
      expect(spawned[1].env?.yumeshelf_external_exe).toBeUndefined();
      expect(harness.service.listAddonTasks().recent.find((r) => r.taskId === t2.taskId)?.status).toBe(
        'completed'
      );

      // Tampered externalExecutablePath violating allowedFileNames fails the task with EXTERNAL_EXECUTABLE_INVALID
      await installedStore.setExternalExecutablePath('direct-task', '/tools/ocr/rogue.exe');
      const t3 = await harness.service.enqueueAddonTask({
        gameKey: 'g-task',
        addonId: 'direct-task',
        actionId: 'scan',
      });
      await new Promise((r) => setTimeout(r, 30));

      const failedRec = harness.service.listAddonTasks().recent.find((r) => r.taskId === t3.taskId);
      expect(failedRec?.status).toBe('failed');
      if (failedRec?.status === 'failed') {
        expect(failedRec.errorCode).toBe('EXTERNAL_EXECUTABLE_INVALID');
      }
    } finally {
      if (prevCollision === undefined) {
        delete process.env.yumeshelf_external_exe;
      } else {
        process.env.yumeshelf_external_exe = prevCollision;
      }
      await harness.service.dispose();
    }
  });
});

describe('AddonHostService uninstall credential clear adapter', () => {
  it('resolves and logs sanitized warning on FUTURE_SCHEMA_VERSION, and rethrows other clearAddonCredentials errors', async () => {
    const warnSpy = vi.fn();
    const clearAddonCredentials = vi
      .fn()
      .mockRejectedValueOnce(new Error('FUTURE_SCHEMA_VERSION'))
      .mockRejectedValueOnce(new Error('EACCES: credential vault locked'));

    const zipBuf = buildZipBuffer([{ name: 'shim.dll', data: Buffer.from('v1') }]);
    const manifestA = makeShimManifest(zipBuf, { id: 'cred-future-addon' });
    const manifestB = makeShimManifest(zipBuf, { id: 'cred-error-addon' });
    const fetchFn = vi.fn(
      async () => new Response(new Uint8Array(zipBuf), { status: 200 })
    ) as unknown as typeof fetch;

    const harness = createMemoryHarness({
      fetchFn,
      logger: { warn: warnSpy },
      credentialVault: {
        clearAddonCredentials,
        getStatus: vi.fn(),
        setCredential: vi.fn(),
        deleteCredential: vi.fn(),
        resolveEnvForAddon: vi.fn(),
      } as unknown as AddonCredentialVault,
    });

    await harness.service.install(manifestA);
    await harness.service.install(manifestB);

    await expect(harness.service.uninstall('cred-future-addon')).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      '[ADDONS][UNINSTALL] Skipping credential clear in future-schema mode',
      { addonId: 'cred-future-addon' }
    );

    await expect(harness.service.uninstall('cred-error-addon')).rejects.toThrow(
      'EACCES: credential vault locked'
    );

    await harness.service.dispose();
  });
});

function makeNodeTaskManifest(
  zipBuf: Buffer,
  overrides: Record<string, unknown> = {}
): AddonManifest {
  const id = typeof overrides.id === 'string' ? overrides.id : 'node-task-addon';
  return parseAddonManifest({
    manifestVersion: 1,
    id,
    name: `Node Task ${id}`,
    version: '1.0.0',
    author: 'YumeShelf',
    description: 'Node runtime task add-on',
    engineCompatibility: ['RPGM'],
    category: 'translation',
    strategy: 'task',
    variants: [
      {
        id: 'default',
        downloadUrl: `https://addons.example.com/${id}.zip`,
        sha256: sha256Hex(zipBuf),
        entryPoint: 'dist/cli.mjs',
        runtime: 'node',
      },
    ],
    configSchema: [
      {
        key: 'provider',
        label: 'Provider',
        type: 'string',
        default: 'openai',
        required: false,
      },
      {
        key: 'model',
        label: 'Model',
        type: 'string',
        required: false,
      },
      {
        key: 'batchSize',
        label: 'Batch Size',
        type: 'number',
        default: 16,
        required: false,
      },
    ],
    actions: [
      {
        id: 'translate',
        label: 'Translate',
        argsTemplate: [
          'run',
          '--game',
          '{{gameDir}}',
          '--provider',
          '{{provider}}',
          '--model',
          '{{model}}',
          '--batch',
          '{{batchSize}}',
        ],
        progressFormat: 'json-stream',
        mutatesGameFiles: false,
        cancellable: true,
      },
    ],
    ...overrides,
  });
}

async function seedInstalledNodeTaskAddon(
  memFs: InMemoryAddonFileSystem,
  manifest: AddonManifest
): Promise<InstalledAddonStore> {
  const addonDir = `/addons/${manifest.id}`;
  await memFs.mkdir(`${addonDir}/dist`, { recursive: true });
  await memFs.writeFileAtomic(`${addonDir}/dist/cli.mjs`, Buffer.from('console.log("ok");\n'));
  const store = new InstalledAddonStore('/addons/installed.json', memFs);
  await store.upsert({
    id: manifest.id,
    version: manifest.version,
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    installDir: addonDir,
    manifest,
  });
  return store;
}

function createSessionMemoryVault(): AddonCredentialVault {
  return new AddonCredentialVault({
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
    },
    credentialsFilePath: '/addons/credentials.enc',
  });
}

describe('AddonHostService runtime: "node" task integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards nodeExecutablePath, scrubs inherited Node env vars, interpolates configSchema defaults/optionals without saved gameRecord.addons, and completes cleanly on close(0, null)', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'dist/cli.mjs', data: Buffer.from('console.log(1);') }]);
    const manifest = makeNodeTaskManifest(zipBuf, {
      credentialsSchema: [
        {
          key: 'optional_token',
          label: 'Optional Token',
          envVar: 'OPT_TOKEN',
          required: false,
        },
      ],
    });
    const installedStore = await seedInstalledNodeTaskAddon(memFs, manifest);
    const expectedEntryReal = await memFs.realpath(`/addons/${manifest.id}/dist/cli.mjs`);
    const credentialVault = createSessionMemoryVault();

    const prevEnvSnapshot = { ...process.env };
    const spawnCalls: Array<{
      command: string;
      args: readonly string[];
      env?: NodeJS.ProcessEnv;
    }> = [];
    let activeChild: (ChildProcess & EventEmitter) | undefined;
    let childSettled = false;
    const spawnDeferred = createDeferred<ChildProcess & EventEmitter>();
    const terminalDeferred = createDeferred<AddonTaskRecord>();
    const warnSpy = vi.fn();

    const mockSpawn: TaskSpawnFn = (command, args, opts) => {
      spawnCalls.push({ command, args, env: opts.env });
      const child = createMockTaskChild(5101);
      activeChild = child;
      spawnDeferred.resolve(child);
      return child;
    };

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      credentialVault,
      nodeExecutablePath: '/custom/electron-runtime',
      taskSpawnFn: mockSpawn,
      taskKillTreeFn: vi.fn(),
      logger: { warn: warnSpy },
      getBaseEnv: () => ({
        Node_Options: '--require /evil.js',
        NODE_EXTRA_CA_CERTS: '/evil.pem',
        ELECTRON_RUN_AS_NODE: '0',
        SAFE_HOST_VAR: 'keep',
      }),
      initialGames: {
        'g-node': { folderPath: '/games/rpg-node' },
      },
    });

    harness.service.onTaskEvent((ev) => {
      if (
        ev.task.status === 'completed' ||
        ev.task.status === 'failed' ||
        ev.task.status === 'cancelled'
      ) {
        childSettled = true;
        terminalDeferred.resolve(ev.task);
      }
    });

    try {
      const enqueued = await harness.service.enqueueAddonTask({
        gameKey: 'g-node',
        addonId: manifest.id,
        actionId: 'translate',
      });
      const child = await spawnDeferred.promise;

      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0].command).toBe('/custom/electron-runtime');
      expect(spawnCalls[0].args).toEqual([
        expectedEntryReal,
        'run',
        '--game',
        '/games/rpg-node',
        '--provider',
        'openai',
        '--batch',
        '16',
      ]);
      expect(spawnCalls[0].env?.ELECTRON_RUN_AS_NODE).toBe('1');
      expect(spawnCalls[0].env?.SAFE_HOST_VAR).toBe('keep');
      expect(spawnCalls[0].env?.Node_Options).toBeUndefined();
      expect(spawnCalls[0].env?.NODE_OPTIONS).toBeUndefined();
      expect(spawnCalls[0].env?.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(spawnCalls[0].env?.OPT_TOKEN).toBeUndefined();
      expect(process.env).toEqual(prevEnvSnapshot);

      child.emit('close', 0, null);
      const terminal = await terminalDeferred.promise;
      expect(terminal.taskId).toBe(enqueued.taskId);
      expect(terminal.status).toBe('completed');
    } finally {
      if (activeChild && !childSettled) {
        activeChild.emit('close', 0, null);
      }
      await harness.service.dispose();
    }
  });

  it('rejects unset required credential with CREDENTIAL_MISSING without spawning and injects configured credentials while scrubbing inherited Node env vars', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'dist/cli.mjs', data: Buffer.from('console.log(1);') }]);
    const manifest = makeNodeTaskManifest(zipBuf, {
      id: 'node-cred-addon',
      credentialsSchema: [
        {
          key: 'api_key',
          label: 'API Key',
          envVar: 'TRANSLATOR_API_KEY',
          required: true,
        },
        {
          key: 'optional_org',
          label: 'Optional Org',
          envVar: 'TRANSLATOR_ORG',
          required: false,
        },
      ],
    });
    const installedStore = await seedInstalledNodeTaskAddon(memFs, manifest);
    const credentialVault = createSessionMemoryVault();

    const prevEnvSnapshot = { ...process.env };
    const spawnCalls: Array<{
      command: string;
      args: readonly string[];
      env?: NodeJS.ProcessEnv;
    }> = [];
    let activeChild: (ChildProcess & EventEmitter) | undefined;
    let childSettled = false;
    const spawnDeferred = createDeferred<ChildProcess & EventEmitter>();
    const terminalDeferred = createDeferred<AddonTaskRecord>();

    const mockSpawn = vi.fn<TaskSpawnFn>((command, args, opts) => {
      spawnCalls.push({ command, args, env: opts.env });
      const child = createMockTaskChild(5201);
      activeChild = child;
      spawnDeferred.resolve(child);
      return child;
    });

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      credentialVault,
      nodeExecutablePath: '/custom/electron-runtime',
      taskSpawnFn: mockSpawn,
      taskKillTreeFn: vi.fn(),
      logger: { warn: vi.fn() },
      getBaseEnv: () => ({
        Node_Options: '--require /evil.js',
        NODE_EXTRA_CA_CERTS: '/evil.pem',
        ELECTRON_RUN_AS_NODE: '0',
        SAFE_HOST_VAR: 'keep',
      }),
      initialGames: {
        'g-cred': { folderPath: '/games/rpg-cred' },
      },
    });

    harness.service.onTaskEvent((ev) => {
      if (
        ev.task.status === 'completed' ||
        ev.task.status === 'failed' ||
        ev.task.status === 'cancelled'
      ) {
        childSettled = true;
        terminalDeferred.resolve(ev.task);
      }
    });

    try {
      await expect(
        harness.service.enqueueAddonTask({
          gameKey: 'g-cred',
          addonId: manifest.id,
          actionId: 'translate',
        })
      ).rejects.toSatisfy((err: unknown) => isAddonError(err) && err.code === 'CREDENTIAL_MISSING');
      expect(mockSpawn).not.toHaveBeenCalled();

      const secretValue = 'sk-host-secret-9999';
      await credentialVault.setCredential(manifest.id, 'api_key', secretValue);

      await harness.service.enqueueAddonTask({
        gameKey: 'g-cred',
        addonId: manifest.id,
        actionId: 'translate',
      });
      const child = await spawnDeferred.promise;

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(spawnCalls[0].env?.TRANSLATOR_API_KEY).toBe(secretValue);
      expect(spawnCalls[0].env?.TRANSLATOR_ORG).toBeUndefined();
      expect(spawnCalls[0].env?.ELECTRON_RUN_AS_NODE).toBe('1');
      expect(spawnCalls[0].env?.SAFE_HOST_VAR).toBe('keep');
      expect(spawnCalls[0].env?.Node_Options).toBeUndefined();
      expect(spawnCalls[0].env?.NODE_OPTIONS).toBeUndefined();
      expect(spawnCalls[0].env?.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(process.env).toEqual(prevEnvSnapshot);

      child.emit('close', 0, null);
      const terminal = await terminalDeferred.promise;
      expect(terminal.status).toBe('completed');
    } finally {
      if (activeChild && !childSettled) {
        activeChild.emit('close', 0, null);
      }
      await harness.service.dispose();
    }
  });

  it('redacts configured secrets in stdout json-stream progress, non-zero stderr failure, and structured Task execution failed warnSpy metadata', async () => {
    const secretValue = 'sk-host-secret-9999';
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'dist/cli.mjs', data: Buffer.from('console.log(1);') }]);
    const manifest = makeNodeTaskManifest(zipBuf, {
      id: 'node-redact-addon',
      credentialsSchema: [
        {
          key: 'api_key',
          label: 'API Key',
          envVar: 'TRANSLATOR_API_KEY',
          required: true,
        },
      ],
    });
    const installedStore = await seedInstalledNodeTaskAddon(memFs, manifest);
    const credentialVault = createSessionMemoryVault();
    await credentialVault.setCredential(manifest.id, 'api_key', secretValue);

    let activeChild: (ChildProcess & EventEmitter) | undefined;
    let childSettled = false;
    const spawnDeferred = createDeferred<ChildProcess & EventEmitter>();
    const progressDeferred = createDeferred<string>();
    const terminalDeferred = createDeferred<AddonTaskRecord>();
    const warnSpy = vi.fn();

    const mockSpawn: TaskSpawnFn = () => {
      const child = createMockTaskChild(5301);
      activeChild = child;
      spawnDeferred.resolve(child);
      return child;
    };

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      credentialVault,
      nodeExecutablePath: '/custom/electron-runtime',
      taskSpawnFn: mockSpawn,
      taskKillTreeFn: vi.fn(),
      logger: { warn: warnSpy },
      getBaseEnv: () => ({
        Node_Options: '--require /evil.js',
        NODE_EXTRA_CA_CERTS: '/evil.pem',
        ELECTRON_RUN_AS_NODE: '0',
        SAFE_HOST_VAR: 'keep',
      }),
      initialGames: {
        'g-redact': { folderPath: '/games/rpg-redact' },
      },
    });

    harness.service.onTaskEvent((ev) => {
      if (ev.task.status === 'running' && ev.task.step !== null) {
        progressDeferred.resolve(ev.task.step);
      }
      if (
        ev.task.status === 'completed' ||
        ev.task.status === 'failed' ||
        ev.task.status === 'cancelled'
      ) {
        childSettled = true;
        terminalDeferred.resolve(ev.task);
      }
    });

    try {
      warnSpy.mockClear();
      const failedTask = await harness.service.enqueueAddonTask({
        gameKey: 'g-redact',
        addonId: manifest.id,
        actionId: 'translate',
      });
      const child = await spawnDeferred.promise;

      (child.stdout as PassThrough).write(`{"percent": 40, "step": "key=${secretValue}"}\n`);
      const runningStep = await progressDeferred.promise;
      expect(runningStep).toContain('[REDACTED]');
      expect(runningStep).not.toContain(secretValue);

      (child.stderr as PassThrough).write(
        `Fatal failure key=${secretValue} at C:\\Users\\alice\\game\\data.json\n`
      );
      child.emit('close', 1, null);

      const terminal = await terminalDeferred.promise;
      expect(terminal.status).toBe('failed');
      if (terminal.status === 'failed') {
        expect(terminal.errorMessage).toContain('[REDACTED]');
        expect(terminal.errorMessage).not.toContain(secretValue);
        expect(terminal.errorMessage).not.toContain('alice');
      }

      const failWarnCall = warnSpy.mock.calls.find(
        ([msg, meta]) =>
          msg === 'Task execution failed' &&
          meta !== null &&
          typeof meta === 'object' &&
          (meta as Record<string, unknown>).taskId === failedTask.taskId
      );
      expect(failWarnCall).toBeDefined();
      const meta = failWarnCall?.[1] as Record<string, unknown>;
      expect(meta.operation).toBe('task.run');
      expect(meta.runtime).toBe('node');
      expect(meta.exitCode).toBe(1);
      expect(meta.signal).toBeNull();
      expect(meta.finishedAt).toBe(1_700_000_000_000);
      expect(typeof meta.error).toBe('string');
      expect(meta.error as string).toContain('[REDACTED]');
      expect(meta.error as string).toContain('<USER_DIR>');
      const serializedMeta = JSON.stringify(meta);
      expect(serializedMeta).not.toContain(secretValue);
      expect(serializedMeta).not.toContain('alice');
    } finally {
      if (activeChild && !childSettled) {
        activeChild.emit('close', 1, null);
      }
      await harness.service.dispose();
    }
  });

  it('cancels a live runtime: "node" task through the injected taskKillTreeFn DI seam without overriding options.taskRunner', async () => {
    const memFs = new InMemoryAddonFileSystem();
    const zipBuf = buildZipBuffer([{ name: 'dist/cli.mjs', data: Buffer.from('console.log(1);') }]);
    const manifest = makeNodeTaskManifest(zipBuf, { id: 'node-cancel-addon' });
    const installedStore = await seedInstalledNodeTaskAddon(memFs, manifest);
    const credentialVault = createSessionMemoryVault();

    let activeChild: (ChildProcess & EventEmitter) | undefined;
    let childSettled = false;
    const spawnDeferred = createDeferred<ChildProcess & EventEmitter>();
    const terminalDeferred = createDeferred<AddonTaskRecord>();
    const taskKillTreeFn = vi.fn(async (_pid: number) => {
      activeChild?.emit('close', null, 'SIGKILL');
    });
    const mockSpawn: TaskSpawnFn = (command) => {
      if (command === 'taskkill') {
        const killer = createMockTaskChild(9999);
        queueMicrotask(() => killer.emit('close', 0, null));
        return killer;
      }
      const child = createMockTaskChild(5432);
      activeChild = child;
      spawnDeferred.resolve(child);
      return child;
    };

    const harness = createMemoryHarness({
      fs: memFs,
      installedStore,
      credentialVault,
      nodeExecutablePath: '/custom/electron-runtime',
      taskSpawnFn: mockSpawn,
      taskKillTreeFn,
      logger: { warn: vi.fn() },
      getBaseEnv: () => ({
        Node_Options: '--require /evil.js',
        NODE_EXTRA_CA_CERTS: '/evil.pem',
        ELECTRON_RUN_AS_NODE: '0',
        SAFE_HOST_VAR: 'keep',
      }),
      initialGames: {
        'g-cancel': { folderPath: '/games/rpg-cancel' },
      },
    });

    harness.service.onTaskEvent((ev) => {
      if (
        ev.task.status === 'completed' ||
        ev.task.status === 'failed' ||
        ev.task.status === 'cancelled'
      ) {
        childSettled = true;
        terminalDeferred.resolve(ev.task);
      }
    });

    try {
      const enqueued = await harness.service.enqueueAddonTask({
        gameKey: 'g-cancel',
        addonId: manifest.id,
        actionId: 'translate',
      });
      await spawnDeferred.promise;

      const cancelled = await harness.service.cancelAddonTask(enqueued.taskId);
      const terminal = await terminalDeferred.promise;

      expect(cancelled).toBe(true);
      expect(taskKillTreeFn).toHaveBeenCalledTimes(1);
      expect(taskKillTreeFn).toHaveBeenCalledWith(5432);
      expect(terminal.status).toBe('cancelled');
      expect(harness.service.listAddonTasks().active).toBeNull();
    } finally {
      if (activeChild && !childSettled) {
        activeChild.emit('close', 0, null);
      }
      await harness.service.dispose();
    }
  });
});
