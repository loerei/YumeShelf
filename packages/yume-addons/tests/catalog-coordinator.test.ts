import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddonCatalogCoordinator,
  InMemoryAddonFileSystem,
  MAX_AUTO_UPDATE_CONCURRENCY,
  MIGRATED_AUTO_INSTALL_ALLOWLIST,
  SSRFValidator,
  isAddonError,
  parseAddonManifest,
  type AddonCatalogCoordinatorOptions,
  type AddonInstallProgressEvent,
  type AddonLogger,
  type AddonManifest,
  type GameAddonCompatibilityEntry,
  type IAddonCredentialClearPort,
  type IAddonGameLibraryPort,
  type IAddonTaskControlPort,
  type ListCatalogResult,
  type RegistryCacheEnvelope,
  type SyncCatalogResult,
} from '../dist/index.js';

/**
 * Compile-time type-contract checks (never invoked at runtime; verified by tsc --noEmit -p tsconfig.test.json).
 */
function _typeContractChecks(
  gameLibrary: IAddonGameLibraryPort,
  credentials: IAddonCredentialClearPort,
  taskControl: IAddonTaskControlPort,
  event: AddonInstallProgressEvent,
  syncResult: SyncCatalogResult,
  listResult: ListCatalogResult,
  gameEntries: readonly GameAddonCompatibilityEntry[]
): void {
  const validOpts: AddonCatalogCoordinatorOptions = {
    addonsDir: '/addons',
    appVersion: '2.10.0',
    gameLibrary,
    credentials,
    taskControl,
  };
  const excessOpts: AddonCatalogCoordinatorOptions = {
    addonsDir: '/addons',
    appVersion: '2.10.0',
    gameLibrary,
    credentials,
    taskControl,
    // @ts-expect-error excess properties must be rejected on AddonCatalogCoordinatorOptions
    unknownExtra: true,
  };
  // @ts-expect-error gameLibrary is required on AddonCatalogCoordinatorOptions
  const missingGameLibrary: AddonCatalogCoordinatorOptions = {
    addonsDir: '/addons',
    appVersion: '2.10.0',
    credentials,
    taskControl,
  };
  // @ts-expect-error credentials is required on AddonCatalogCoordinatorOptions
  const missingCredentials: AddonCatalogCoordinatorOptions = {
    addonsDir: '/addons',
    appVersion: '2.10.0',
    gameLibrary,
    taskControl,
  };
  // @ts-expect-error taskControl is required on AddonCatalogCoordinatorOptions
  const missingTaskControl: AddonCatalogCoordinatorOptions = {
    addonsDir: '/addons',
    appVersion: '2.10.0',
    gameLibrary,
    credentials,
  };

  if (event.status === 'completed') {
    // @ts-expect-error downloadedBytes does not exist on completed progress events
    void event.downloadedBytes;
  }
  if (event.status === 'downloading') {
    // @ts-expect-error message does not exist on downloading progress events
    void event.message;
  }

  void validOpts;
  void excessOpts;
  void missingGameLibrary;
  void missingCredentials;
  void missingTaskControl;
  void syncResult;
  void listResult;
  void gameEntries;
}
void _typeContractChecks;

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

function makePublicSsrfValidator(): SSRFValidator {
  return new SSRFValidator({
    dnsResolver: async () => ['93.184.216.34'],
  });
}

function makeLaunchArgsManifest(overrides: Record<string, unknown> = {}): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'background-chromium',
    name: 'Background Runner',
    version: '1.0.0',
    description: 'Keeps Chromium games running in background',
    author: 'YumeShelf',
    category: 'utility',
    strategy: 'launch-args',
    launchArgs: ['--disable-background-timer-throttling'],
    engineCompatibility: ['HTML'],
    ...overrides,
  });
}

function makeDownloadableManifest(
  zipBuf: Buffer,
  overrides: Record<string, unknown> = {}
): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'sample-tool',
    name: 'Sample Tool',
    version: '1.0.0',
    description: 'Sample downloadable companion add-on',
    author: 'YumeShelf',
    category: 'utility',
    strategy: 'companion',
    engineCompatibility: ['Unity'],
    variants: [
      {
        id: 'universal',
        os: ['win32', 'linux', 'darwin'],
        arch: ['x64', 'arm64', 'x86'],
        downloadUrl: 'https://cdn.example.com/sample-tool-1.0.0.zip',
        sha256: sha256Hex(zipBuf),
        entryPoint: 'tool.sh',
      },
    ],
    ...overrides,
  });
}

function makePorts(overrides: {
  gameEngine?: string | null;
  activeAddonIds?: Set<string>;
  busyTaskAddonIds?: Set<string>;
  pendingMigrated?: string[];
} = {}) {
  const activeAddonIds = overrides.activeAddonIds ?? new Set<string>();
  const busyTaskAddonIds = overrides.busyTaskAddonIds ?? new Set<string>();
  const pendingMigrated = overrides.pendingMigrated ?? [];
  const prunedAddons: string[] = [];
  const clearedCredentials: string[] = [];
  const cancelledTasks: string[] = [];
  const clearedMigrated: string[] = [];

  const gameLibrary: IAddonGameLibraryPort = {
    getGameEngine: async () => overrides.gameEngine ?? 'HTML',
    isAddonUsedByActiveGame: async (addonId) => activeAddonIds.has(addonId),
    pruneAddonFromAllGames: async (addonId) => {
      prunedAddons.push(addonId);
    },
    getPendingMigratedAddons: async () => [...pendingMigrated],
    clearPendingMigratedAddon: async (addonId) => {
      clearedMigrated.push(addonId);
    },
  };

  const credentials: IAddonCredentialClearPort = {
    clearAddonCredentials: async (addonId) => {
      clearedCredentials.push(addonId);
    },
  };

  const taskControl: IAddonTaskControlPort = {
    hasTaskForAddon: (addonId) => busyTaskAddonIds.has(addonId),
    cancelByAddon: async (addonId) => {
      cancelledTasks.push(addonId);
      return busyTaskAddonIds.has(addonId) ? 1 : 0;
    },
  };

  return {
    gameLibrary,
    credentials,
    taskControl,
    prunedAddons,
    clearedCredentials,
    cancelledTasks,
    clearedMigrated,
  };
}

describe('AddonCatalogCoordinator (in-memory headless)', () => {
  it('deduplicates concurrent listCatalog(), creates custom registryCachePath parents on POSIX & Windows, falls back to cache offline, and rethrows SSRF_BLOCKED', async () => {
    const manifest = makeLaunchArgsManifest();
    const cachePaths = [
      { addonsDir: '/addons', cachePath: '/custom-cache/nested/registry-cache.json', platform: 'linux' as const },
      { addonsDir: 'C:/addons', cachePath: 'C:/custom-cache/nested/registry-cache.json', platform: 'win32' as const },
    ];

    for (const { addonsDir, cachePath, platform } of cachePaths) {
      const fs = new InMemoryAddonFileSystem();
      const ports = makePorts({ gameEngine: 'HTML' });
      let fetchCount = 0;

      const coordinator = new AddonCatalogCoordinator({
        addonsDir,
        appVersion: '2.10.0',
        fs,
        registryCachePath: cachePath,
        ssrfValidator: makePublicSsrfValidator(),
        targetPlatform: platform,
        nowFn: () => 1_710_000_000_000,
        fetchFn: (async () => {
          fetchCount += 1;
          return new Response(JSON.stringify({ addons: [manifest] }), { status: 200 });
        }) as typeof fetch,
        gameLibrary: ports.gameLibrary,
        credentials: ports.credentials,
        taskControl: ports.taskControl,
      });

      const [resA, resB]: [ListCatalogResult, ListCatalogResult] = await Promise.all([
        coordinator.listCatalog('game-1'),
        coordinator.listCatalog(),
      ]);

      assert.equal(fetchCount, 1);
      assert.equal(resA.offline, false);
      assert.equal(resA.addons.length, 1);
      assert.equal(resA.compatibility?.['background-chromium'], 'exact');
      assert.equal(resB.compatibility, undefined);
      assert.equal(await fs.exists(cachePath), true);

      const persisted = JSON.parse(
        String(await fs.readFile(cachePath, 'utf8'))
      ) as RegistryCacheEnvelope;
      assert.equal(persisted.schemaVersion, 1);
      assert.equal(persisted.addons.length, 1);
      assert.equal(persisted.addons[0].id, 'background-chromium');

      // Offline fallback reads persisted cache
      const warnings: string[] = [];
      const logger: AddonLogger = {
        warn: (msg) => {
          warnings.push(msg);
        },
      };
      const offlineCoordinator = new AddonCatalogCoordinator({
        addonsDir,
        appVersion: '2.10.0',
        fs,
        registryCachePath: cachePath,
        ssrfValidator: makePublicSsrfValidator(),
        targetPlatform: platform,
        logger,
        fetchFn: (async () => {
          throw new Error('network unreachable');
        }) as typeof fetch,
        gameLibrary: ports.gameLibrary,
        credentials: ports.credentials,
        taskControl: ports.taskControl,
      });

      const offlineRes: SyncCatalogResult = await offlineCoordinator.listCatalog();
      assert.equal(offlineRes.offline, true);
      assert.equal(offlineRes.addons[0].id, 'background-chromium');
      assert.equal(warnings.length, 1);

      // SSRF_BLOCKED is never masked by offline cache fallback
      const blockedSsrf = new SSRFValidator({
        dnsResolver: async () => ['127.0.0.1'],
      });
      const ssrfCoordinator = new AddonCatalogCoordinator({
        addonsDir,
        appVersion: '2.10.0',
        fs,
        registryCachePath: cachePath,
        ssrfValidator: blockedSsrf,
        targetPlatform: platform,
        gameLibrary: ports.gameLibrary,
        credentials: ports.credentials,
        taskControl: ports.taskControl,
      });

      await assert.rejects(
        () => ssrfCoordinator.listCatalog(),
        (err: unknown) => isAddonError(err) && err.code === 'SSRF_BLOCKED'
      );
    }
  });

  it('cleans up per-addon queue entries after overlapping resolved and rejected operations settle', async () => {
    const fs = new InMemoryAddonFileSystem();
    const ports = makePorts();
    const coordinator = new AddonCatalogCoordinator({
      addonsDir: '/addons',
      appVersion: '2.10.0',
      fs,
      gameLibrary: ports.gameLibrary,
      credentials: ports.credentials,
      taskControl: ports.taskControl,
    });

    const order: string[] = [];
    const p1 = coordinator.enqueueForAddon('addon-a', async () => {
      order.push('a1-start');
      await Promise.resolve();
      order.push('a1-end');
      return 'ok-1';
    });
    const p2 = coordinator.enqueueForAddon('addon-a', async () => {
      order.push('a2-reject');
      throw new Error('boom');
    });
    const p3 = coordinator.enqueueForAddon('addon-a', async () => {
      order.push('a3-ok');
      return 'ok-3';
    });

    assert.equal(coordinator.getPendingQueueCount(), 1);

    assert.equal(await p1, 'ok-1');
    await assert.rejects(() => p2, /boom/);
    assert.equal(await p3, 'ok-3');
    // Wait one microtask for finally() cleanup
    await Promise.resolve();
    assert.equal(coordinator.getPendingQueueCount(), 0);
    assert.deepEqual(order, ['a1-start', 'a1-end', 'a2-reject', 'a3-ok']);
  });

  it('streams download progress, redacts error messages via sanitizeErrorMessage, and falls back safely when sanitizer throws', async () => {
    const fs = new InMemoryAddonFileSystem();
    const ports = makePorts();
    const payload = Buffer.from('#!/bin/sh\necho hi\n', 'utf8');
    const zipBuf = buildZipBuffer([{ name: 'tool.sh', data: payload }]);
    const manifest = makeDownloadableManifest(zipBuf);

    const events: AddonInstallProgressEvent[] = [];
    const coordinator = new AddonCatalogCoordinator({
      addonsDir: '/addons',
      appVersion: '2.10.0',
      fs,
      ssrfValidator: makePublicSsrfValidator(),
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      fetchFn: (async () =>
        new Response(new Uint8Array(zipBuf), {
          status: 200,
          headers: { 'content-length': String(zipBuf.byteLength) },
        })) as typeof fetch,
      gameLibrary: ports.gameLibrary,
      credentials: ports.credentials,
      taskControl: ports.taskControl,
    });

    const unsub = coordinator.onInstallProgress((ev) => events.push(ev));
    const installed = await coordinator.install(manifest);
    unsub();

    assert.equal(installed.id, 'sample-tool');
    assert.ok(events.some((e) => e.status === 'downloading' && e.downloadedBytes > 0));
    assert.equal(events[events.length - 1].status, 'completed');

    // Error redaction via sanitizeErrorMessage
    const redactedEvents: AddonInstallProgressEvent[] = [];
    const failCoordinator = new AddonCatalogCoordinator({
      addonsDir: '/addons',
      appVersion: '2.10.0',
      fs,
      ssrfValidator: makePublicSsrfValidator(),
      sanitizeErrorMessage: (m) => m.replace(/C:\\Users\\Alice/g, '<USER>'),
      fetchFn: (async () => {
        throw new Error('Failed at C:\\Users\\Alice\\secret.zip');
      }) as typeof fetch,
      gameLibrary: ports.gameLibrary,
      credentials: ports.credentials,
      taskControl: ports.taskControl,
    });

    await assert.rejects(
      () =>
        failCoordinator.install(manifest, {
          onProgress: (ev) => redactedEvents.push(ev),
        }),
      /C:\\Users\\Alice\\secret\.zip/
    );
    const errorEv = redactedEvents.find((e) => e.status === 'error');
    assert.ok(errorEv && errorEv.status === 'error');
    assert.equal(errorEv.message.includes('C:\\Users\\Alice'), false);
    assert.ok(errorEv.message.includes('<USER>'));

    // Throwing sanitizeErrorMessage falls back to 'Installation failed' without masking original error
    const fallbackEvents: AddonInstallProgressEvent[] = [];
    const throwingSanitizerCoordinator = new AddonCatalogCoordinator({
      addonsDir: '/addons',
      appVersion: '2.10.0',
      fs,
      ssrfValidator: makePublicSsrfValidator(),
      sanitizeErrorMessage: () => {
        throw new Error('sanitizer crashed');
      },
      fetchFn: (async () => {
        throw new Error('original download error');
      }) as typeof fetch,
      gameLibrary: ports.gameLibrary,
      credentials: ports.credentials,
      taskControl: ports.taskControl,
    });

    await assert.rejects(
      () =>
        throwingSanitizerCoordinator.install(manifest, {
          onProgress: (ev) => fallbackEvents.push(ev),
        }),
      /original download error/
    );
    const fallbackEv = fallbackEvents.find((e) => e.status === 'error');
    assert.ok(fallbackEv && fallbackEv.status === 'error');
    assert.equal(fallbackEv.message, 'Installation failed');
  });

  it('preserves user fields across upgrades and local archive imports, enforces local size cap, supports setExternalExecutable, hasAddonData, and uninstall({ removeData })', async () => {
    const fs = new InMemoryAddonFileSystem();
    const ports = makePorts({ gameEngine: 'Unity' });
    const toolExePath = 'C:/ExternalTools/my-tool.exe';
    await fs.mkdir('C:/ExternalTools', { recursive: true });
    await fs.writeFile(toolExePath, Buffer.from('MZfake-pe-header'));

    const externalExecutableSpec = {
      label: 'External Helper',
      description: 'External helper binary',
      allowedFileNames: ['my-tool.exe'],
    };
    const zipV1 = buildZipBuffer([{ name: 'tool.sh', data: Buffer.from('v1') }]);
    const manifestV1 = makeDownloadableManifest(zipV1, {
      version: '1.0.0',
      externalExecutable: externalExecutableSpec,
    });
    const zipV2 = buildZipBuffer([{ name: 'tool.sh', data: Buffer.from('v2') }]);
    const manifestV2 = makeDownloadableManifest(zipV2, {
      version: '2.0.0',
      externalExecutable: externalExecutableSpec,
      variants: [
        {
          id: 'universal',
          os: ['win32', 'linux', 'darwin'],
          arch: ['x64', 'arm64', 'x86'],
          downloadUrl: 'https://cdn.example.com/sample-tool-2.0.0.zip',
          sha256: sha256Hex(zipV2),
          entryPoint: 'tool.sh',
        },
      ],
    });

    const coordinator = new AddonCatalogCoordinator({
      addonsDir: 'C:/addons',
      appVersion: '2.10.0',
      fs,
      ssrfValidator: makePublicSsrfValidator(),
      targetPlatform: 'win32',
      targetArch: 'x64',
      localArchiveMaxUncompressedBytes: 2048,
      nowFn: () => 1_710_000_000_000,
      fetchFn: (async (input) => {
        const url = String(input);
        const buf = url.includes('2.0.0') ? zipV2 : zipV1;
        return new Response(new Uint8Array(buf), { status: 200 });
      }) as typeof fetch,
      gameLibrary: ports.gameLibrary,
      credentials: ports.credentials,
      taskControl: ports.taskControl,
    });

    // Install v1 and customize user settings
    const recV1 = await coordinator.install(manifestV1);
    await coordinator.setPinned('sample-tool', true);
    await coordinator.setAutoUpdate('sample-tool', false);
    await coordinator.setExternalExecutable('sample-tool', toolExePath);

    // Upgrade to v2 preserves pinned, autoUpdate, installedAt, externalExecutablePath
    const recV2 = await coordinator.install(manifestV2);
    assert.equal(recV2.version, '2.0.0');
    assert.equal(recV2.pinned, true);
    assert.equal(recV2.autoUpdate, false);
    assert.equal(recV2.installedAt, recV1.installedAt);
    assert.equal(recV2.externalExecutablePath, toolExePath);

    // listForGame returns compatibility
    const gameEntries: GameAddonCompatibilityEntry[] = await coordinator.listForGame('game-unity');
    assert.equal(gameEntries.length, 1);
    assert.equal(gameEntries[0].compatibility, 'exact');

    // Local archive import upgrades to v3 while preserving fields
    const localManifestV3 = {
      manifestVersion: 1,
      id: 'sample-tool',
      name: 'Sample Tool',
      version: '3.0.0',
      description: 'Local archive v3',
      author: 'YumeShelf',
      category: 'utility',
      strategy: 'companion',
      engineCompatibility: ['Unity'],
      entryPoint: 'tool.sh',
      externalExecutable: externalExecutableSpec,
    };
    const localZipV3 = buildZipBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(localManifestV3), 'utf8') },
      { name: 'tool.sh', data: Buffer.from('v3') },
    ]);
    await fs.mkdir('C:/imports', { recursive: true });
    await fs.writeFile('C:/imports/sample-v3.zip', localZipV3);

    const recV3 = await coordinator.importLocalArchive('C:/imports/sample-v3.zip');
    assert.equal(recV3.version, '3.0.0');
    assert.equal(recV3.pinned, true);
    assert.equal(recV3.autoUpdate, false);
    assert.equal(recV3.externalExecutablePath, toolExePath);

    // Oversized local archive rejected by localArchiveMaxUncompressedBytes
    const hugeZip = buildZipBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(localManifestV3), 'utf8') },
      { name: 'big.bin', data: Buffer.alloc(3000, 1) },
    ]);
    await fs.writeFile('C:/imports/huge.zip', hugeZip);
    await assert.rejects(
      () => coordinator.importLocalArchive('C:/imports/huge.zip'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // Clear external executable
    const afterClearExe = await coordinator.setExternalExecutable('sample-tool', null);
    assert.equal(afterClearExe[0].externalExecutablePath, undefined);

    // hasAddonData & uninstall({ removeData })
    assert.equal(await coordinator.hasAddonData('sample-tool'), false);
    await fs.mkdir('C:/addon-data/sample-tool', { recursive: true });
    await fs.writeFile('C:/addon-data/sample-tool/state.json', '{}');
    assert.equal(await coordinator.hasAddonData('sample-tool'), true);

    await coordinator.uninstall('sample-tool', { removeData: false });
    assert.equal(await coordinator.hasAddonData('sample-tool'), true);
    assert.deepEqual(ports.prunedAddons, ['sample-tool']);
    assert.deepEqual(ports.clearedCredentials, ['sample-tool']);
    assert.deepEqual(ports.cancelledTasks, ['sample-tool']);

    // Re-install and uninstall with removeData: true
    await coordinator.install(manifestV2);
    await coordinator.uninstall('sample-tool', { removeData: true });
    assert.equal(await coordinator.hasAddonData('sample-tool'), false);
  });

  it('skips active-game and task-busy add-ons in runGuardedAutoUpdateForAddon and auto-installs only allowlisted pending migrated add-ons', async () => {
    const fs = new InMemoryAddonFileSystem();
    const activeAddonIds = new Set<string>();
    const busyTaskAddonIds = new Set<string>();
    const bgV1 = makeLaunchArgsManifest({ id: 'background-chromium', version: '1.0.0' });
    const bgV2 = makeLaunchArgsManifest({ id: 'background-chromium', version: '2.0.0' });

    const ports = makePorts({
      activeAddonIds,
      busyTaskAddonIds,
      pendingMigrated: ['background-chromium', 'not-allowlisted-addon'],
    });

    const coordinator = new AddonCatalogCoordinator({
      addonsDir: '/addons',
      appVersion: '2.10.0',
      fs,
      ssrfValidator: makePublicSsrfValidator(),
      fetchFn: (async () =>
        new Response(JSON.stringify({ addons: [bgV1] }), { status: 200 })) as typeof fetch,
      gameLibrary: ports.gameLibrary,
      credentials: ports.credentials,
      taskControl: ports.taskControl,
    });

    assert.equal(MAX_AUTO_UPDATE_CONCURRENCY, 3);
    assert.equal(MIGRATED_AUTO_INSTALL_ALLOWLIST.has('background-chromium'), true);
    assert.equal(MIGRATED_AUTO_INSTALL_ALLOWLIST.has('xunity-autotranslator'), true);

    // processPendingMigratedAddons installs allowlisted add-on and clears it, ignoring non-allowlisted
    await coordinator.processPendingMigratedAddons();
    assert.deepEqual(ports.clearedMigrated, ['background-chromium']);
    assert.equal((await coordinator.listInstalled()).length, 1);

    // Active game blocks guarded auto-update
    activeAddonIds.add('background-chromium');
    const skippedActive = await coordinator.runGuardedAutoUpdateForAddon('background-chromium', bgV2);
    assert.equal(skippedActive?.version, '1.0.0');
    activeAddonIds.clear();

    // Busy task blocks guarded auto-update
    busyTaskAddonIds.add('background-chromium');
    const skippedTask = await coordinator.runGuardedAutoUpdateForAddon('background-chromium', bgV2);
    assert.equal(skippedTask?.version, '1.0.0');
    busyTaskAddonIds.clear();

    // Unblocked guarded auto-update upgrades cleanly
    const upgraded = await coordinator.runGuardedAutoUpdateForAddon('background-chromium', bgV2);
    assert.equal(upgraded?.version, '2.0.0');
  });

  it('rejects throwing operations with exact signal.reason when pre-aborted and halts processPendingMigratedAddons gracefully', async () => {
    const fs = new InMemoryAddonFileSystem();
    const abortErr = new Error('AddonHostService disposed');
    abortErr.name = 'AbortError';
    const controller = new AbortController();
    controller.abort(abortErr);

    let pendingPortCalls = 0;
    const basePorts = makePorts({ pendingMigrated: ['background-chromium'] });
    const gameLibrary: IAddonGameLibraryPort = {
      ...basePorts.gameLibrary,
      getPendingMigratedAddons: async () => {
        pendingPortCalls += 1;
        return ['background-chromium'];
      },
    };

    const coordinator = new AddonCatalogCoordinator({
      addonsDir: '/addons',
      appVersion: '2.10.0',
      fs,
      signal: controller.signal,
      gameLibrary,
      credentials: basePorts.credentials,
      taskControl: basePorts.taskControl,
    });

    const manifest = makeLaunchArgsManifest();

    await assert.rejects(() => coordinator.listCatalog(), (err: unknown) => err === abortErr);
    await assert.rejects(() => coordinator.install(manifest), (err: unknown) => err === abortErr);
    await assert.rejects(
      () => coordinator.importLocalArchive('/imports/a.zip'),
      (err: unknown) => err === abortErr
    );
    await assert.rejects(
      () => coordinator.runGuardedAutoUpdateForAddon('background-chromium', manifest),
      (err: unknown) => err === abortErr
    );

    // processPendingMigratedAddons exits gracefully without calling downstream ports
    await coordinator.processPendingMigratedAddons();
    assert.equal(pendingPortCalls, 0);
  });
});
