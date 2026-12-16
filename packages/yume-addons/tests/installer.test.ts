import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { Writable } from 'node:stream';
import * as zlib from 'node:zlib';
import {
  AddonInstaller,
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  LocalArchiveImporter,
  SSRFValidator,
  ZipExtractor,
  isAddonError,
  parseAddonManifest,
  resolveContainedAddonDataPath,
  type AddonLogger,
  type AddonManifest,
} from '../dist/index.js';

interface ZipSpecEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  externalAttrs?: number;
}

function buildZipBuffer(entries: readonly ZipSpecEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 0;
    const payload = method === 8 ? zlib.deflateRawSync(entry.data) : entry.data;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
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
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(entry.externalAttrs ?? 0, 38);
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

function makePublicValidator(): SSRFValidator {
  return new SSRFValidator({ dnsResolver: async () => ['93.184.216.34'] });
}

function makeManifest(zipBuf: Buffer, overrides: Record<string, unknown> = {}): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'test-shim',
    name: 'Test Shim',
    version: '1.0.0',
    author: 'YumeShelf',
    description: 'Test shim',
    engineCompatibility: ['Unity'],
    category: 'utility',
    strategy: 'shim',
    downloadUrl: 'https://example.com/test-shim.zip',
    sha256: sha256Hex(zipBuf),
    shimFiles: ['plugin.dll'],
    ...overrides,
  });
}

describe('ZipExtractor', () => {
  it('extracts DEFLATE archives without calling fs.readFile on the .zip path', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });
    const zipBuf = buildZipBuffer([
      { name: 'plugin.dll', data: Buffer.from('hello-deflate-world'), method: 8 },
    ]);
    await fs.writeFile('/in/archive.zip', zipBuf);

    const origReadFile = fs.readFile.bind(fs);
    fs.readFile = async (p, enc) => {
      if (p.endsWith('.zip')) {
        throw new Error('ZipExtractor must not call fs.readFile on .zip');
      }
      return origReadFile(p, enc);
    };

    const extractor = new ZipExtractor(fs);
    const files = await extractor.extract('/in/archive.zip', '/out');
    assert.deepEqual(files, ['plugin.dll']);
    assert.equal(await origReadFile('/out/plugin.dll', 'utf8'), 'hello-deflate-world');
  });

  it('rejects Zip-Slip, DOS device names, NTFS ADS, symlinks, and already-aborted AbortSignal', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });
    const extractor = new ZipExtractor(fs);

    const adversarial: ZipSpecEntry[] = [
      { name: '../evil.dll', data: Buffer.from('x') },
      { name: 'sub\\..\\..\\evil.dll', data: Buffer.from('x') },
      { name: 'CON.txt', data: Buffer.from('x') },
      { name: 'file.txt:ads', data: Buffer.from('x') },
      { name: 'link.txt', data: Buffer.from('/etc/passwd'), externalAttrs: (0o120000 << 16) >>> 0 },
    ];

    for (let i = 0; i < adversarial.length; i++) {
      const p = `/in/bad-${i}.zip`;
      await fs.writeFile(p, buildZipBuffer([adversarial[i]]));
      await assert.rejects(
        () => extractor.extract(p, `/out-${i}`),
        (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_SECURITY_VIOLATION',
        `Expected ${adversarial[i].name} to be rejected`
      );
    }

    const okZip = buildZipBuffer([{ name: 'ok.txt', data: Buffer.from('ok') }]);
    await fs.writeFile('/in/ok.zip', okZip);
    const abortCtrl = new AbortController();
    abortCtrl.abort(new DOMException('Aborted', 'AbortError'));
    await assert.rejects(
      () => extractor.extract('/in/ok.zip', '/out-aborted', { signal: abortCtrl.signal }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(await fs.exists('/out-aborted/ok.txt'), false);
  });

  it('enforces Zip-Bomb limits across DEFLATE and cumulative STORE entries, and rejects invalid numeric bounds', async () => {
    assert.throws(() => new ZipExtractor(new InMemoryAddonFileSystem(), { maxUncompressedBytes: 0 }), RangeError);
    assert.throws(() => new ZipExtractor(new InMemoryAddonFileSystem(), { maxEntries: -1 }), RangeError);

    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });
    const extractor = new ZipExtractor(fs, { maxUncompressedBytes: 1024, maxCompressionRatio: 10 });

    // High-ratio DEFLATE bomb
    const bombZip = buildZipBuffer([{ name: 'bomb.bin', data: Buffer.alloc(4096, 0x41), method: 8 }]);
    await fs.writeFile('/in/bomb.zip', bombZip);
    await assert.rejects(
      () => extractor.extract('/in/bomb.zip', '/out-bomb'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // Cumulative STORE overflow across multiple entries (600 + 600 > 1024)
    const storeZip = buildZipBuffer([
      { name: 'a.bin', data: Buffer.alloc(600, 1), method: 0 },
      { name: 'b.bin', data: Buffer.alloc(600, 2), method: 0 },
    ]);
    await fs.writeFile('/in/store.zip', storeZip);
    await assert.rejects(
      () => extractor.extract('/in/store.zip', '/out-store'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
  });
});

describe('AddonInstaller & LocalArchiveImporter', () => {
  it('installs via streaming download + incremental SHA-256 with zero leftover staging files and no .zip in targetDir', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    const zipBuf = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v1-bytes'), method: 8 }]);
    const manifest = makeManifest(zipBuf);

    const installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => new Response(new Uint8Array(zipBuf), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      nowFn: () => 1000,
    });

    const record = await installer.install(manifest, { currentAppVersion: '2.10.0' });
    assert.equal(record.id, 'test-shim');
    assert.equal(await fs.readFile('/addons/test-shim/plugin.dll', 'utf8'), 'v1-bytes');

    const targetEntries = await fs.readdir('/addons/test-shim');
    assert.deepEqual(targetEntries, ['plugin.dll']);

    const addonsEntries = await fs.readdir('/addons');
    assert.equal(
      addonsEntries.some((name) => name.startsWith('.staging_') || name.startsWith('.backup_')),
      false
    );
  });

  it('rejects minAppVersion mismatch, missing variant, CHECKSUM_MISMATCH, maxDownloadBytes overflow, and uninstall traversal', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    const zipBuf = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v1'), method: 0 }]);

    const installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => new Response(new Uint8Array(zipBuf), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      maxDownloadBytes: 1024,
    });

    await assert.rejects(
      () => installer.install(makeManifest(zipBuf, { minAppVersion: '3.0.0' }), { currentAppVersion: '2.10.0' }),
      (err: unknown) => isAddonError(err) && err.code === 'APP_VERSION_INCOMPATIBLE'
    );

    const macOnlyManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'mac-only',
      name: 'Mac Only',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Mac',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'shim',
      variants: [
        {
          os: ['darwin'],
          arch: ['arm64'],
          downloadUrl: 'https://example.com/mac.zip',
          sha256: sha256Hex(zipBuf),
          shimFiles: ['plugin.dylib'],
        },
      ],
    });
    await assert.rejects(
      () =>
        installer.install(macOnlyManifest, {
          currentAppVersion: '2.10.0',
          targetOs: 'win32',
          targetArch: 'x64',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'VARIANT_NOT_FOUND'
    );

    // CHECKSUM_MISMATCH leaves zero staging files
    await assert.rejects(
      () => installer.install(makeManifest(zipBuf, { sha256: '0'.repeat(64) }), { currentAppVersion: '2.10.0' }),
      (err: unknown) => isAddonError(err) && err.code === 'CHECKSUM_MISMATCH'
    );
    assert.equal(
      (await fs.readdir('/addons')).some((n) => n.startsWith('.staging_')),
      false
    );

    // maxDownloadBytes overflow leaves zero staging files
    const smallLimitInstaller = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => new Response(new Uint8Array(zipBuf), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      maxDownloadBytes: 10,
    });
    await assert.rejects(
      () => smallLimitInstaller.install(makeManifest(zipBuf), { currentAppVersion: '2.10.0' }),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    assert.equal(
      (await fs.readdir('/addons')).some((n) => n.startsWith('.staging_')),
      false
    );

    // uninstall('../escape') rejected without calling rm
    let rmCalled = false;
    const origRm = fs.rm.bind(fs);
    fs.rm = async (p, opts) => {
      rmCalled = true;
      return origRm(p, opts);
    };
    await assert.rejects(
      () => installer.uninstall('../escape'),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
    assert.equal(rmCalled, false);
  });

  it('enforces rolling per-chunk inactivity timeout and mid-stream caller AbortSignal cancellation', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    const zipBuf = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('chunked-data'), method: 0 }]);
    const mid = Math.floor(zipBuf.length / 2);

    // Active chunks every 20_000ms (> 30_000ms total) succeed without timing out
    const activeFetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => controller.enqueue(new Uint8Array(zipBuf.subarray(0, mid))), 20_000);
          setTimeout(() => {
            controller.enqueue(new Uint8Array(zipBuf.subarray(mid)));
            controller.close();
          }, 40_000);
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: activeFetch,
      ssrfValidator: makePublicValidator(),
      timeoutMs: 30_000,
    });

    const flush = () => new Promise<void>((r) => setImmediate(r));

    const activePromise = installer.install(makeManifest(zipBuf), { currentAppVersion: '2.10.0' });
    await flush();
    t.mock.timers.tick(20_000);
    await flush();
    t.mock.timers.tick(20_000);
    const rec = await activePromise;
    assert.equal(rec.id, 'test-shim');

    // Stalled stream aborts at inactivity timeoutMs and leaves zero staging files
    const stalledFetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const stalledInstaller = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: stalledFetch,
      ssrfValidator: makePublicValidator(),
      timeoutMs: 30_000,
    });

    const stallPromise = stalledInstaller.install(makeManifest(zipBuf, { id: 'stalled-addon' }), {
      currentAppVersion: '2.10.0',
    });
    await flush();
    t.mock.timers.tick(30_000);
    await assert.rejects(() => stallPromise, (err: unknown) => err instanceof Error && err.name === 'TimeoutError');
    assert.equal(
      (await fs.readdir('/addons')).some((n) => n.startsWith('.staging_')),
      false
    );

    // Mid-stream caller AbortSignal rejects immediately before inactivityTimeoutMs
    const callerAbort = new AbortController();
    const abortPromise = stalledInstaller.install(makeManifest(zipBuf, { id: 'aborted-addon' }), {
      currentAppVersion: '2.10.0',
      signal: callerAbort.signal,
    });
    await flush();
    callerAbort.abort(new DOMException('Caller cancelled', 'AbortError'));
    await assert.rejects(() => abortPromise, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(
      (await fs.readdir('/addons')).some((n) => n.startsWith('.staging_')),
      false
    );
  });

  it('handles upgrade swap, fresh-install rollback, dual-failure non-masking, post-commit EBUSY, and LocalArchiveImporter', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    const warnings: string[] = [];
    const logger: AddonLogger = { warn: (msg) => warnings.push(msg) };

    const v1Zip = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v1'), method: 0 }]);
    const v2Zip = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v2'), method: 0 }]);

    // LocalArchiveImporter fresh install v1
    await fs.mkdir('/local', { recursive: true });
    await fs.writeFile('/local/v1.zip', v1Zip);
    const importer = new LocalArchiveImporter('/addons', fs, new ZipExtractor(fs), store, { logger });
    await importer.importArchive('/local/v1.zip', makeManifest(v1Zip, { version: '1.0.0' }), {
      currentAppVersion: '2.10.0',
    });
    assert.equal(await fs.readFile('/addons/test-shim/plugin.dll', 'utf8'), 'v1');

    // Upgrade to v2 with post-commit backupDir EBUSY: resolves cleanly, retains v2, logs warn
    const origRm = fs.rm.bind(fs);
    fs.rm = async (p, opts) => {
      if (p.includes('.backup_')) {
        const err = new Error('EBUSY') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return origRm(p, opts);
    };
    const v2Installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => new Response(new Uint8Array(v2Zip), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      logger,
    });
    const upgraded = await v2Installer.install(makeManifest(v2Zip, { version: '2.0.0' }), {
      currentAppVersion: '2.10.0',
    });
    assert.equal(upgraded.version, '2.0.0');
    assert.equal(await fs.readFile('/addons/test-shim/plugin.dll', 'utf8'), 'v2');
    assert.ok(warnings.some((w) => w.includes('backupDir')));
    fs.rm = origRm;

    // Fresh-install store failure + dual rollback failure: original store error is NOT masked
    const storeErr = new Error('store write failed');
    const failingStore = new InstalledAddonStore('/addons/installed.json', fs);
    failingStore.upsert = async () => {
      throw storeErr;
    };
    fs.rm = async (p, opts) => {
      if (p === '/addons/fresh-fail') {
        throw new Error('secondary rollback rm error');
      }
      return origRm(p, opts);
    };
    const dualFailInstaller = new AddonInstaller('/addons', fs, new ZipExtractor(fs), failingStore, {
      fetchFn: (async () => new Response(new Uint8Array(v1Zip), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      logger,
    });
    await assert.rejects(
      () => dualFailInstaller.install(makeManifest(v1Zip, { id: 'fresh-fail' }), { currentAppVersion: '2.10.0' }),
      (err: unknown) => err === storeErr
    );
    assert.ok(warnings.some((w) => w.includes('rollback failed')));
    fs.rm = origRm;
  });

  it('installs, upgrades, and uninstalls manifest-only launch-args add-on without variants or network calls', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    let fetchCalls = 0;
    const installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => {
        fetchCalls++;
        throw new Error('fetch should not be called for manifest-only launch-args add-on');
      }) as typeof fetch,
      ssrfValidator: makePublicValidator(),
    });

    const manifestV1: AddonManifest = {
      manifestVersion: 1,
      id: 'background-chromium',
      name: 'Background Runner (Chromium / NW.js)',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Prevents Chromium games from pausing when unfocused.',
      category: 'utility',
      engineCompatibility: ['HTML', { tag: 'RPGM', variants: ['mv', 'mz'] }],
      strategy: 'launch-args',
      launchArgs: ['--disable-background-timer-throttling'],
    };

    const installed = await installer.install(manifestV1, { currentAppVersion: '2.11.0' });
    assert.equal(fetchCalls, 0);
    assert.equal(installed.id, 'background-chromium');
    assert.equal(installed.version, '1.0.0');
    assert.equal(installed.selectedVariant, undefined);
    assert.equal(installed.installDir, '/addons/background-chromium');
    assert.equal(await fs.exists('/addons/background-chromium/manifest.json'), true);
    const savedV1 = JSON.parse(String(await fs.readFile('/addons/background-chromium/manifest.json', 'utf8'))) as AddonManifest;
    assert.equal(savedV1.version, '1.0.0');
    assert.equal((await store.load()).addons.find((a) => a.id === 'background-chromium')?.version, '1.0.0');

    const upgraded = await installer.install({ ...manifestV1, version: '1.1.0' }, { currentAppVersion: '2.11.0' });
    assert.equal(fetchCalls, 0);
    assert.equal(upgraded.version, '1.1.0');
    assert.equal((await store.load()).addons.find((a) => a.id === 'background-chromium')?.version, '1.1.0');

    await installer.uninstall('background-chromium');
    assert.equal(await fs.exists('/addons/background-chromium'), false);
    assert.equal((await store.load()).addons.find((a) => a.id === 'background-chromium'), undefined);
  });

  it('rejects remote install when a locally-parsed variant omits downloadUrl or sha256', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    const installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => {
        throw new Error('fetch should not be called');
      }) as typeof fetch,
      ssrfValidator: makePublicValidator(),
    });

    const localOnlyManifest: AddonManifest = {
      manifestVersion: 1,
      id: 'local-only-companion',
      name: 'Local Only Companion',
      version: '1.0.0',
      author: 'loerei',
      description: 'Parsed in local mode',
      category: 'utility',
      engineCompatibility: ['Unity'],
      strategy: 'companion',
      variants: [
        {
          downloadUrl: '',
          sha256: '',
          entryPoint: 'helper.exe',
        },
      ],
    };

    await assert.rejects(
      () => installer.install(localOnlyManifest, { currentAppVersion: '2.10.0', targetOs: 'win32', targetArch: 'x64' }),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_INVALID'
    );
  });

  it('resolveContainedAddonDataPath enforces ADDON_ID_PATTERN and strict containment', () => {
    assert.equal(resolveContainedAddonDataPath('/user-data/addon-data/', 'luna-ocr'), '/user-data/addon-data/luna-ocr');
    assert.equal(
      resolveContainedAddonDataPath('C:\\Users\\demo\\addon-data\\', 'luna-ocr'),
      'C:/Users/demo/addon-data/luna-ocr'
    );

    for (const badId of ['', '../escape', 'a/b', 'a\\b', '..hidden', 'UPPER', '-leading', 'a']) {
      assert.throws(
        () => resolveContainedAddonDataPath('/user-data/addon-data', badId),
        (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION',
        `Expected invalid id "${badId}" to throw PATH_CONTAINMENT_VIOLATION`
      );
    }
    for (const badDir of ['', '   ', '/user-data/addon\0data']) {
      assert.throws(
        () => resolveContainedAddonDataPath(badDir, 'luna-ocr'),
        (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
      );
    }
  });

  it('preserves addon-data/<id>/ across remote and local upgrades and deletes it only when removeData is true', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/user-data/addons/installed.json', fs);
    const addonDataDir = '/user-data/addon-data';
    const v1Zip = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v1-bin') }]);
    const v2Zip = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v2-bin') }]);
    const v3Zip = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.from('v3-local') }]);

    let currentZip = v1Zip;
    const installer = new AddonInstaller('/user-data/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => new Response(new Uint8Array(currentZip), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
    });
    const importer = new LocalArchiveImporter('/user-data/addons', fs, new ZipExtractor(fs), store);

    await installer.install(makeManifest(v1Zip, { id: 'heavy-tool', version: '1.0.0' }), {
      currentAppVersion: '2.11.0',
    });

    const dataFile = `${addonDataDir}/heavy-tool/models/ocr.bin`;
    await fs.mkdir(`${addonDataDir}/heavy-tool/models`, { recursive: true });
    await fs.writeFile(dataFile, Buffer.from('persistent-weights'));

    // Remote upgrade swaps addons/heavy-tool/ while preserving addon-data/heavy-tool/
    currentZip = v2Zip;
    await installer.install(makeManifest(v2Zip, { id: 'heavy-tool', version: '2.0.0' }), {
      currentAppVersion: '2.11.0',
    });
    assert.equal(String(await fs.readFile('/user-data/addons/heavy-tool/plugin.dll', 'utf8')), 'v2-bin');
    assert.equal(String(await fs.readFile(dataFile, 'utf8')), 'persistent-weights');

    // Local archive upgrade also preserves addon-data/heavy-tool/
    await fs.mkdir('/tmp', { recursive: true });
    await fs.writeFile('/tmp/v3.zip', v3Zip);
    await importer.importArchive('/tmp/v3.zip', makeManifest(v3Zip, { id: 'heavy-tool', version: '3.0.0' }), {
      currentAppVersion: '2.11.0',
    });
    assert.equal(String(await fs.readFile('/user-data/addons/heavy-tool/plugin.dll', 'utf8')), 'v3-local');
    assert.equal(String(await fs.readFile(dataFile, 'utf8')), 'persistent-weights');

    // Default uninstall preserves addon-data/heavy-tool/
    await installer.uninstall('heavy-tool', { addonDataDir });
    assert.equal(await fs.exists('/user-data/addons/heavy-tool'), false);
    assert.equal(await fs.exists(dataFile), true);

    // Re-install and uninstall with removeData: true deletes addon-data/heavy-tool/
    await installer.install(makeManifest(v2Zip, { id: 'heavy-tool', version: '2.0.0' }), {
      currentAppVersion: '2.11.0',
    });
    await installer.uninstall('heavy-tool', { removeData: true, addonDataDir });
    assert.equal(await fs.exists('/user-data/addons/heavy-tool'), false);
    assert.equal(await fs.exists(`${addonDataDir}/heavy-tool`), false);
  });

  it('cleans up .staging_* archive and dir on download ENOSPC and extraction DISK_SPACE_INSUFFICIENT', async () => {
    const zipBuf = buildZipBuffer([{ name: 'plugin.dll', data: Buffer.alloc(1024, 0x33) }]);
    const manifest = makeManifest(zipBuf, { id: 'disk-guard' });

    // 1. Download ENOSPC maps to DISK_SPACE_INSUFFICIENT and cleans up staging artifacts
    const downloadFs = new InMemoryAddonFileSystem();
    const downloadStore = new InstalledAddonStore('/addons/installed.json', downloadFs);
    const enospcErr = Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
    downloadFs.createWriteStream = () =>
      new Writable({
        write(_chunk, _enc, cb) {
          cb(enospcErr);
        },
      });
    const downloadInstaller = new AddonInstaller('/addons', downloadFs, new ZipExtractor(downloadFs), downloadStore, {
      fetchFn: (async () => new Response(new Uint8Array(zipBuf), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      nowFn: () => 7000,
    });

    await assert.rejects(
      () => downloadInstaller.install(manifest, { currentAppVersion: '2.11.0' }),
      (err: unknown) =>
        isAddonError(err) && err.code === 'DISK_SPACE_INSUFFICIENT' && err.cause === enospcErr
    );
    const dlEntries = await downloadFs.readdir('/addons');
    assert.equal(dlEntries.some((n) => n.startsWith('.staging_')), false);

    // 2. Extraction DISK_SPACE_INSUFFICIENT cleans up both .staging_*.zip and .staging_* dir
    const extractFs = new InMemoryAddonFileSystem({ availableBytes: 512 });
    const extractStore = new InstalledAddonStore('/addons/installed.json', extractFs);
    const extractInstaller = new AddonInstaller('/addons', extractFs, new ZipExtractor(extractFs), extractStore, {
      fetchFn: (async () => new Response(new Uint8Array(zipBuf), { status: 200 })) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      nowFn: () => 8000,
    });

    await assert.rejects(
      () => extractInstaller.install(manifest, { currentAppVersion: '2.11.0' }),
      (err: unknown) => isAddonError(err) && err.code === 'DISK_SPACE_INSUFFICIENT'
    );
    const exEntries = await extractFs.readdir('/addons');
    assert.equal(exEntries.some((n) => n.startsWith('.staging_')), false);
  });

  it('installs manifest-only companion and task add-ons declaring externalExecutable without variants or network calls', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new InstalledAddonStore('/addons/installed.json', fs);
    let fetchCalls = 0;

    const installer = new AddonInstaller('/addons', fs, new ZipExtractor(fs), store, {
      fetchFn: (async () => {
        fetchCalls++;
        throw new Error('fetch must not be called for manifest-only externalExecutable add-on');
      }) as typeof fetch,
      ssrfValidator: makePublicValidator(),
    });

    const companionManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'ext-companion',
      name: 'External Companion',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Manifest-only companion',
      engineCompatibility: '*',
      category: 'translation',
      strategy: 'companion',
      externalExecutable: { label: 'Companion EXE', allowedFileNames: ['tool.exe'] },
    });
    const compRecord = await installer.install(companionManifest, { currentAppVersion: '2.11.0' });
    assert.equal(compRecord.id, 'ext-companion');
    assert.equal(await fs.exists('/addons/ext-companion/manifest.json'), true);

    const taskManifest = parseAddonManifest({
      manifestVersion: 1,
      id: 'ext-task',
      name: 'External Task',
      version: '1.0.0',
      author: 'YumeShelf',
      description: 'Manifest-only task',
      engineCompatibility: '*',
      category: 'utility',
      strategy: 'task',
      externalExecutable: { label: 'Task CLI' },
      actions: [{ id: 'run', label: 'Run', argsTemplate: ['--game', '{{gameDir}}'] }],
    });
    const taskRecord = await installer.install(taskManifest, { currentAppVersion: '2.11.0' });
    assert.equal(taskRecord.id, 'ext-task');
    assert.equal(await fs.exists('/addons/ext-task/manifest.json'), true);
    assert.equal(fetchCalls, 0);
  });
});
