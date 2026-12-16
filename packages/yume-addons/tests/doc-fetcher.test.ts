import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddonDocFetcher,
  AddonRegistryClient,
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  MAX_ADDON_DOC_BYTES,
  SSRFValidator,
  isAddonError,
  parseAddonManifest,
  type AddonDocFetcherOptions,
  type AddonLogger,
  type AddonManifest,
  type InstalledAddonRecord,
} from '../dist/index.js';

/**
 * Compile-time type-contract checks (never invoked at runtime; verified by tsc --noEmit -p tsconfig.test.json).
 */
function _typeContractChecks(
  installedStore: InstalledAddonStore,
  registryClient: AddonRegistryClient
): void {
  const validOpts: AddonDocFetcherOptions = {
    addonsDir: '/addons',
    installedStore,
    registryClient,
  };
  const excessOpts: AddonDocFetcherOptions = {
    addonsDir: '/addons',
    installedStore,
    registryClient,
    // @ts-expect-error excess properties must be rejected on AddonDocFetcherOptions
    unknownExtra: true,
  };
  // @ts-expect-error addonsDir is required on AddonDocFetcherOptions
  const missingAddonsDir: AddonDocFetcherOptions = {
    installedStore,
    registryClient,
  };
  // @ts-expect-error installedStore is required on AddonDocFetcherOptions
  const missingInstalledStore: AddonDocFetcherOptions = {
    addonsDir: '/addons',
    registryClient,
  };
  // @ts-expect-error registryClient is required on AddonDocFetcherOptions
  const missingRegistryClient: AddonDocFetcherOptions = {
    addonsDir: '/addons',
    installedStore,
  };
  void validOpts;
  void excessOpts;
  void missingAddonsDir;
  void missingInstalledStore;
  void missingRegistryClient;
}
void _typeContractChecks;

function makePublicSsrfValidator(): SSRFValidator {
  return new SSRFValidator({
    dnsResolver: async () => ['93.184.216.34'],
  });
}

function makeManifest(overrides: Record<string, unknown> = {}): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id: 'sample-addon',
    name: 'Sample Add-on',
    version: '1.0.0',
    description: 'Sample description',
    author: 'YumeShelf',
    category: 'utility',
    strategy: 'launch-args',
    launchArgs: ['--sample'],
    engineCompatibility: ['HTML'],
    readmeUrl: 'https://raw.githubusercontent.com/yumeshelf/sample-addon/main/README.md',
    changelogUrl: 'https://raw.githubusercontent.com/yumeshelf/sample-addon/main/CHANGELOG.md',
    licenseUrl: 'https://raw.githubusercontent.com/yumeshelf/sample-addon/main/LICENSE',
    ...overrides,
  });
}

function makeInstalledRecord(
  addonsDir: string,
  manifest: AddonManifest
): InstalledAddonRecord & { readonly installDir: string } {
  const normDir = addonsDir.replace(/\\/g, '/').replace(/\/+$/, '');
  return {
    id: manifest.id,
    version: manifest.version,
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    installDir: `${normDir}/${manifest.id}`,
    manifest,
  };
}

interface TrackedStreamHandle {
  readonly response: Response;
  readonly readStarted: Promise<void>;
  readonly getCancelCount: () => number;
  readonly getReleaseLockCount: () => number;
}

function createTrackedStreamResponse(
  stream: ReadableStream<Uint8Array>,
  init?: ResponseInit
): TrackedStreamHandle {
  let cancelCount = 0;
  let releaseLockCount = 0;
  let resolveReadStarted: (() => void) | undefined;
  const readStarted = new Promise<void>((resolve) => {
    resolveReadStarted = resolve;
  });
  const response = new Response(stream, init);
  const body = response.body;
  assert.ok(body, 'Expected Response to have a ReadableStream body');
  const origGetReader = body.getReader.bind(body);

  Object.defineProperty(body, 'getReader', {
    value: () => {
      const reader = origGetReader();
      const origRead = reader.read.bind(reader);
      const origCancel = reader.cancel.bind(reader);
      const origReleaseLock = reader.releaseLock.bind(reader);
      reader.read = () => {
        resolveReadStarted?.();
        return origRead();
      };
      reader.cancel = (reason?: unknown) => {
        cancelCount += 1;
        return origCancel(reason);
      };
      reader.releaseLock = () => {
        releaseLockCount += 1;
        return origReleaseLock();
      };
      return reader;
    },
  });

  return {
    response,
    readStarted,
    getCancelCount: () => cancelCount,
    getReleaseLockCount: () => releaseLockCount,
  };
}

describe('AddonDocFetcher (in-memory headless)', () => {
  it('validates docFetchTimeoutMs and maxDocBytes fail-fast with RangeError', () => {
    const fs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/addons/installed.json', fs);
    const registryClient = new AddonRegistryClient(fs);

    for (const badTimeout of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () =>
          new AddonDocFetcher({
            addonsDir: '/addons',
            fs,
            installedStore,
            registryClient,
            docFetchTimeoutMs: badTimeout,
          }),
        RangeError
      );
    }

    for (const badBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () =>
          new AddonDocFetcher({
            addonsDir: '/addons',
            fs,
            installedStore,
            registryClient,
            maxDocBytes: badBytes,
          }),
        RangeError
      );
    }
  });

  it('rejects invalid addonId with static error message and rejects unknown docType', async () => {
    const fs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/addons/installed.json', fs);
    const registryClient = new AddonRegistryClient(fs);
    const fetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
    });

    for (const badId of ['', '   ', '__proto__', 'constructor', 'prototype']) {
      await assert.rejects(
        () => fetcher.getDoc(badId, 'readme'),
        (err: unknown) => err instanceof Error && err.message === 'Invalid addonId'
      );
    }

    await assert.rejects(
      () => fetcher.getDoc('sample-addon', 'unknown' as 'readme'),
      /Invalid docType/
    );
  });

  it('serves local README.md, CHANGELOG.md, and LICENSE* precedence across Windows, Linux, and macOS paths without network fetch', async () => {
    const platformDirs = [
      'C:/addons',
      '/addons',
      '/Users/alice/Library/Application Support/YumeShelf/addons',
    ] as const;

    for (const addonsDir of platformDirs) {
      const fs = new InMemoryAddonFileSystem();
      const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
      const registryClient = new AddonRegistryClient(fs);
      const manifest = makeManifest();
      const record = makeInstalledRecord(addonsDir, manifest);
      await fs.mkdir(record.installDir, { recursive: true });
      await installedStore.upsert(record);

      await fs.writeFile(`${record.installDir}/README.md`, `# Local README (${addonsDir})`);
      await fs.writeFile(`${record.installDir}/CHANGELOG.md`, `## 1.0.0 (${addonsDir})`);
      await fs.writeFile(`${record.installDir}/LICENSE.txt`, 'MIT txt');
      await fs.writeFile(`${record.installDir}/LICENSE.md`, 'MIT md');

      let fetchCalls = 0;
      const fetcher = new AddonDocFetcher({
        addonsDir,
        fs,
        installedStore,
        registryClient,
        ssrfValidator: makePublicSsrfValidator(),
        fetchFn: (async () => {
          fetchCalls += 1;
          return new Response('remote should not be called');
        }) as typeof fetch,
      });

      assert.equal(await fetcher.getDoc('sample-addon', 'readme'), `# Local README (${addonsDir})`);
      assert.equal(await fetcher.getDoc('sample-addon', 'changelog'), `## 1.0.0 (${addonsDir})`);
      // LICENSE.md takes precedence over LICENSE.txt
      assert.equal(await fetcher.getDoc('sample-addon', 'license'), 'MIT md');

      // LICENSE takes precedence over LICENSE.md
      await fs.writeFile(`${record.installDir}/LICENSE`, 'MIT bare');
      assert.equal(await fetcher.getDoc('sample-addon', 'license'), 'MIT bare');
      assert.equal(fetchCalls, 0);
    }
  });

  it('rejects local symlinks, directory masquerading, and oversized local doc files', async () => {
    const fs = new InMemoryAddonFileSystem();
    const addonsDir = '/addons';
    const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
    const registryClient = new AddonRegistryClient(fs);
    const manifest = makeManifest();
    const record = makeInstalledRecord(addonsDir, manifest);
    await fs.mkdir(record.installDir, { recursive: true });
    await fs.mkdir('/outside', { recursive: true });
    await fs.writeFile('/outside/secret.md', 'secret');
    await installedStore.upsert(record);

    const fetcher = new AddonDocFetcher({
      addonsDir,
      fs,
      installedStore,
      registryClient,
      maxDocBytes: 16,
    });

    // Symlink escape
    fs.addSymlink(`${record.installDir}/README.md`, '/outside/secret.md');
    await assert.rejects(
      () => fetcher.getDoc('sample-addon', 'readme'),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );

    // Directory where CHANGELOG.md is expected
    await fs.mkdir(`${record.installDir}/CHANGELOG.md`, { recursive: true });
    await assert.rejects(
      () => fetcher.getDoc('sample-addon', 'changelog'),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );

    // Oversized local LICENSE
    await fs.writeFile(`${record.installDir}/LICENSE`, 'x'.repeat(17));
    await assert.rejects(
      () => fetcher.getDoc('sample-addon', 'license'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
  });

  it('uses getLastKnownCatalog on hit (skipping registryClient.loadCache) and hydrates via setLastKnownCatalog on miss', async () => {
    const fs = new InMemoryAddonFileSystem();
    const addonsDir = '/addons';
    const installedStore = new InstalledAddonStore(`${addonsDir}/installed.json`, fs);
    const registryClient = new AddonRegistryClient(fs);
    const manifest = makeManifest({
      id: 'catalog-addon',
      readmeUrl: 'https://raw.githubusercontent.com/yumeshelf/catalog-addon/main/README.md',
    });

    let loadCacheCalls = 0;
    const origLoadCache = registryClient.loadCache.bind(registryClient);
    registryClient.loadCache = async (cachePath: string) => {
      loadCacheCalls += 1;
      return origLoadCache(cachePath);
    };

    const fetchFn = (async () =>
      new Response('# Remote Catalog README', { status: 200 })) as typeof fetch;

    // 1. Hit path: getLastKnownCatalog returns manifest -> loadCache is skipped
    const hitFetcher = new AddonDocFetcher({
      addonsDir,
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      fetchFn,
      getLastKnownCatalog: () => [manifest],
    });

    const hitDoc = await hitFetcher.getDoc('catalog-addon', 'readme');
    assert.equal(hitDoc, '# Remote Catalog README');
    assert.equal(loadCacheCalls, 0);

    // 2. Miss path: getLastKnownCatalog returns null -> falls back to loadCache & hydrates setLastKnownCatalog
    await fs.mkdir(addonsDir, { recursive: true });
    await fs.writeFile(
      `${addonsDir}/registry-cache.json`,
      JSON.stringify({
        schemaVersion: 1,
        fetchedAt: '2026-01-01T00:00:00.000Z',
        addons: [manifest],
      })
    );

    let hydrated: readonly AddonManifest[] | null = null;
    const missFetcher = new AddonDocFetcher({
      addonsDir,
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      fetchFn,
      getLastKnownCatalog: () => null,
      setLastKnownCatalog: (addons) => {
        hydrated = addons;
      },
    });

    const missDoc = await missFetcher.getDoc('catalog-addon', 'readme');
    assert.equal(missDoc, '# Remote Catalog README');
    assert.equal(loadCacheCalls, 1);
    assert.ok(hydrated !== null);
    assert.equal((hydrated as readonly AddonManifest[]).length, 1);
    assert.equal((hydrated as readonly AddonManifest[])[0].id, 'catalog-addon');
  });

  it('enforces Content-Length pre-check, non-2xx error handling, and streaming maxDocBytes with reader cleanup', async () => {
    const fs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/addons/installed.json', fs);
    const registryClient = new AddonRegistryClient(fs);
    const manifest = makeManifest();

    const warnings: Array<{ message: string; meta?: Readonly<Record<string, unknown>> }> = [];
    const logger: AddonLogger = {
      warn: (message, meta) => {
        warnings.push({ message, meta });
      },
    };

    // 1. Non-2xx status
    const notFoundFetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      logger,
      getLastKnownCatalog: () => [manifest],
      fetchFn: (async () => new Response('missing', { status: 404 })) as typeof fetch,
    });
    await assert.rejects(
      () => notFoundFetcher.getDoc('sample-addon', 'readme'),
      (err: unknown) => isAddonError(err) && err.code === 'REGISTRY_FETCH_FAILED'
    );

    // 2. Content-Length exceeds maxDocBytes
    const oversizedHeaderFetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      maxDocBytes: 10,
      logger,
      getLastKnownCatalog: () => [manifest],
      fetchFn: (async () =>
        new Response('small', {
          status: 200,
          headers: { 'content-length': '11' },
        })) as typeof fetch,
    });
    await assert.rejects(
      () => oversizedHeaderFetcher.getDoc('sample-addon', 'readme'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // 3. Streaming overflow cancels reader and releases lock
    const overflowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6).fill(65));
        controller.enqueue(new Uint8Array(6).fill(66));
        controller.close();
      },
    });
    const trackedOverflow = createTrackedStreamResponse(overflowStream, { status: 200 });
    const overflowFetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      maxDocBytes: 10,
      logger,
      getLastKnownCatalog: () => [manifest],
      fetchFn: (async () => trackedOverflow.response) as typeof fetch,
    });
    await assert.rejects(
      () => overflowFetcher.getDoc('sample-addon', 'readme'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    assert.ok(trackedOverflow.getCancelCount() >= 1, 'Expected reader.cancel() on maxDocBytes overflow');
    assert.equal(
      trackedOverflow.getReleaseLockCount(),
      1,
      'Expected reader.releaseLock() on maxDocBytes overflow'
    );
    assert.equal(warnings.length, 3);
    assert.equal(MAX_ADDON_DOC_BYTES, 1_048_576);
  });

  it('aborts stalled remote stream deterministically via fake timers and cleans up reader', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const fs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/addons/installed.json', fs);
    const registryClient = new AddonRegistryClient(fs);
    const manifest = makeManifest();

    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Leave stream open without enqueuing so reader.read() stays pending while reader.cancel() resolves cleanly
      },
    });
    const trackedStalled = createTrackedStreamResponse(stalledStream, { status: 200 });

    const fetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      docFetchTimeoutMs: 500,
      getLastKnownCatalog: () => [manifest],
      fetchFn: (async () => trackedStalled.response) as typeof fetch,
    });

    const pending = fetcher.getDoc('sample-addon', 'readme');
    await trackedStalled.readStarted;

    t.mock.timers.tick(500);

    await assert.rejects(
      () => pending,
      (err: unknown) => err instanceof DOMException && err.name === 'TimeoutError'
    );
    assert.ok(trackedStalled.getCancelCount() >= 1, 'Expected reader.cancel() on stalled-stream timeout');
    assert.equal(
      trackedStalled.getReleaseLockCount(),
      1,
      'Expected reader.releaseLock() on stalled-stream timeout'
    );
  });

  it('cancels reader and releases lock on mid-stream AbortSignal cancellation and rejects pre-aborted signal', async () => {
    const fs = new InMemoryAddonFileSystem();
    const installedStore = new InstalledAddonStore('/addons/installed.json', fs);
    const registryClient = new AddonRegistryClient(fs);
    const manifest = makeManifest();

    // 1. Pre-aborted signal rejects before fetchFn is called
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    let preFetchCalls = 0;
    const preFetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      signal: preAborted.signal,
      getLastKnownCatalog: () => [manifest],
      fetchFn: (async () => {
        preFetchCalls += 1;
        return new Response('nope');
      }) as typeof fetch,
    });
    await assert.rejects(() => preFetcher.getDoc('sample-addon', 'readme'), /already aborted/);
    assert.equal(preFetchCalls, 0);

    // 2. Mid-stream abort cancels reader and releases lock
    const midAbort = new AbortController();
    const slowStream = new ReadableStream<Uint8Array>({
      start() {
        // Leave stream open without enqueuing so reader.read() stays pending until AbortSignal triggers cancel()
      },
    });
    const trackedSlow = createTrackedStreamResponse(slowStream, { status: 200 });

    const midFetcher = new AddonDocFetcher({
      addonsDir: '/addons',
      fs,
      installedStore,
      registryClient,
      ssrfValidator: makePublicSsrfValidator(),
      signal: midAbort.signal,
      getLastKnownCatalog: () => [manifest],
      fetchFn: (async () => trackedSlow.response) as typeof fetch,
    });

    const pending = midFetcher.getDoc('sample-addon', 'readme');
    await trackedSlow.readStarted;
    midAbort.abort(new Error('caller cancelled'));

    await assert.rejects(() => pending, /caller cancelled/);
    assert.ok(trackedSlow.getCancelCount() >= 1, 'Expected reader.cancel() on mid-stream abort');
    assert.equal(
      trackedSlow.getReleaseLockCount(),
      1,
      'Expected reader.releaseLock() on mid-stream abort'
    );
  });
});
