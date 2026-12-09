import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddonRegistryClient,
  DEFAULT_ADDON_REGISTRY_URL,
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  SSRFValidator,
  isAddonError,
  resolveRegistryUrlFromEnv,
  type AddonLogger,
} from '../dist/index.js';

const VALID_SHA = 'b'.repeat(64);
const SAMPLE_MANIFEST = {
  manifestVersion: 1,
  id: 'sample-addon',
  name: 'Sample Addon',
  version: '1.0.0',
  author: 'YumeShelf',
  description: 'Test addon',
  engineCompatibility: '*',
  category: 'utility',
  strategy: 'launch-args',
  launchArgs: ['--fast'],
};

function makePublicValidator(): SSRFValidator {
  return new SSRFValidator({ dnsResolver: async () => ['93.184.216.34'] });
}

describe('AddonRegistryClient', () => {
  it('resolves registry URL from explicit env object without implicit process.env reads', () => {
    assert.equal(resolveRegistryUrlFromEnv({}), DEFAULT_ADDON_REGISTRY_URL);
    assert.equal(
      resolveRegistryUrlFromEnv({ YUMESHELF_ADDON_REGISTRY_URL: 'https://custom.example/reg.json' }),
      'https://custom.example/reg.json'
    );
  });

  it('fetches, persists schemaVersion: 1 cache atomically, and falls back offline with logger.warn', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/cache', { recursive: true });
    const cachePath = '/cache/addons.json';
    const warnings: string[] = [];
    const logger: AddonLogger = { warn: (msg) => warnings.push(msg) };

    const okFetch = (async () =>
      new Response(JSON.stringify({ addons: [SAMPLE_MANIFEST] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const client = new AddonRegistryClient(fs, {
      fetchFn: okFetch,
      ssrfValidator: makePublicValidator(),
      nowFn: () => 1_700_000_000_000,
      logger,
    });

    const synced = await client.fetchRegistry(cachePath);
    assert.equal(synced.schemaVersion, 1);
    assert.equal(synced.addons.length, 1);
    assert.equal(synced.addons[0].id, 'sample-addon');

    // Offline fallback
    const offlineClient = new AddonRegistryClient(fs, {
      fetchFn: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
      ssrfValidator: makePublicValidator(),
      logger,
    });
    const fallback = await offlineClient.fetchRegistry(cachePath);
    assert.equal(fallback.addons[0].id, 'sample-addon');
    assert.equal(warnings.length, 1);
  });

  it('enforces end-to-end timeoutMs during mid-body stall via fake timers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const fs = new InMemoryAddonFileSystem();
    const stalledFetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"addons": ['));
          // Never closes — stalls mid-body
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const client = new AddonRegistryClient(fs, {
      fetchFn: stalledFetch,
      ssrfValidator: makePublicValidator(),
      timeoutMs: 5_000,
    });

    const promise = client.fetchRegistry();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(5_000);

    await assert.rejects(
      () => promise,
      (err: unknown) => isAddonError(err) && err.code === 'REGISTRY_FETCH_FAILED'
    );
  });

  it('rejects responses exceeding maxResponseBytes', async () => {
    const fs = new InMemoryAddonFileSystem();
    const bigFetch = (async () =>
      new Response(JSON.stringify({ addons: [SAMPLE_MANIFEST] }), {
        status: 200,
      })) as typeof fetch;

    const client = new AddonRegistryClient(fs, {
      fetchFn: bigFetch,
      ssrfValidator: makePublicValidator(),
      maxResponseBytes: 32,
    });

    await assert.rejects(
      () => client.fetchRegistry(),
      (err: unknown) => isAddonError(err) && err.code === 'REGISTRY_FETCH_FAILED'
    );
  });

  it('quarantines corrupt cache even with throwing logger, and rejects future schemaVersion > 1 without mutating disk', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/cache', { recursive: true });
    const cachePath = '/cache/addons.json';
    await fs.writeFile(cachePath, '{not-valid-json');

    const throwingLogger: AddonLogger = {
      warn() {
        throw new Error('logger exploded');
      },
    };

    const client = new AddonRegistryClient(fs, {
      ssrfValidator: makePublicValidator(),
      nowFn: () => 12345,
      logger: throwingLogger,
    });

    const loaded = await client.loadCache(cachePath);
    assert.equal(loaded, null);
    assert.equal(await fs.exists(cachePath), false);
    assert.equal(await fs.exists(`${cachePath}.corrupt.12345`), true);

    // Future schemaVersion > 1 must fail fast without renaming
    await fs.writeFile(cachePath, JSON.stringify({ schemaVersion: 2, addons: [] }));
    await assert.rejects(
      () => client.loadCache(cachePath),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_VERSION_UNSUPPORTED'
    );
    assert.equal(await fs.exists(cachePath), true);
  });
});

describe('InstalledAddonStore', () => {
  it('serializes concurrent upserts, recovers after a failed mutation, sorts installedAt ascending, and persists pinned/autoUpdate', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/store', { recursive: true });
    const storePath = '/store/installed.json';

    let tick = 1000;
    const store = new InstalledAddonStore(storePath, fs, { nowFn: () => (tick += 1000) });

    await Promise.all([
      store.upsert({
        id: 'addon-b',
        version: '1.0.0',
        installedAt: '2026-01-02T00:00:00.000Z',
        pinned: false,
        autoUpdate: true,
      }),
      store.upsert({
        id: 'addon-a',
        version: '2.0.0',
        installedAt: '2026-01-01T00:00:00.000Z',
        pinned: true,
        autoUpdate: false,
      }),
    ]);

    const loaded = await store.load();
    assert.equal(loaded.schemaVersion, 1);
    assert.deepEqual(
      loaded.addons.map((a) => a.id),
      ['addon-a', 'addon-b']
    );

    await store.setPinned('addon-b', true);
    await store.setAutoUpdate('addon-a', true);
    const updated = await store.load();
    assert.equal(updated.addons[0].autoUpdate, true);
    assert.equal(updated.addons[1].pinned, true);

    // Rejected-mutation queue recovery: one-shot writeFileAtomic failure must not poison subsequent upserts
    const origWriteAtomic = fs.writeFileAtomic.bind(fs);
    let failOnce = true;
    fs.writeFileAtomic = async (p, d) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated disk error');
      }
      return origWriteAtomic(p, d);
    };

    const p1 = store.upsert({
      id: 'addon-fail',
      version: '1.0.0',
      installedAt: '2026-01-03T00:00:00.000Z',
      pinned: false,
      autoUpdate: false,
    });
    const p2 = store.upsert({
      id: 'addon-c',
      version: '1.0.0',
      installedAt: '2026-01-04T00:00:00.000Z',
      pinned: false,
      autoUpdate: false,
    });

    await assert.rejects(() => p1, /simulated disk error/);
    const afterRecovery = await p2;
    assert.deepEqual(
      afterRecovery.addons.map((a) => a.id),
      ['addon-a', 'addon-b', 'addon-c']
    );
  });

  it('quarantines corrupt installed.json and rejects future schemaVersion > 1 without disk mutation', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/store', { recursive: true });
    const storePath = '/store/installed.json';
    await fs.writeFile(storePath, 'corrupt-json');

    const store = new InstalledAddonStore(storePath, fs, { nowFn: () => 99999 });
    const empty = await store.load();
    assert.deepEqual(empty, { schemaVersion: 1, addons: [] });
    assert.equal(await fs.exists(`${storePath}.corrupt.99999`), true);

    await fs.writeFile(storePath, JSON.stringify({ schemaVersion: 99, addons: [] }));
    await assert.rejects(
      () => store.load(),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_VERSION_UNSUPPORTED'
    );
    assert.equal(await fs.exists(storePath), true);
  });

  it('keeps VALID_SHA constant referenced for typecheck hygiene', () => {
    assert.equal(VALID_SHA.length, 64);
  });
});
