import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddonLifecycleEngine,
  InMemoryAddonFileSystem,
  SESSION_FILE_NAME,
  ShimFileCollisionError,
  isAddonError,
  parseAddonManifest,
  type AddonLogger,
  type AddonManifest,
} from '../dist/index.js';

const VALID_SHA = 'c'.repeat(64);

function makeShimManifest(id: string, shimFiles: readonly string[]): AddonManifest {
  return parseAddonManifest({
    manifestVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    author: 'YumeShelf',
    description: 'Shim addon',
    engineCompatibility: ['Unity'],
    category: 'utility',
    strategy: 'shim',
    downloadUrl: `https://example.com/${id}.zip`,
    sha256: VALID_SHA,
    shimFiles,
  });
}

describe('AddonLifecycleEngine', () => {
  it('merges launch-args, enforces case/NFC collision rules by targetPlatform, and mirrors/reverts shims cleanly', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/game', { recursive: true });
    await fs.mkdir('/addons/a', { recursive: true });
    await fs.mkdir('/addons/b', { recursive: true });
    await fs.writeFile('/game/Foo.dll', 'vanilla-foo');
    await fs.writeFile('/addons/a/Foo.dll', 'shim-a');
    await fs.writeFile('/addons/b/foo.dll', 'shim-b');

    const addonA = makeShimManifest('addon-a', ['Foo.dll']);
    const addonB = makeShimManifest('addon-b', ['foo.dll']);

    // win32 & darwin: Foo.dll vs foo.dll MUST collide with zero gameDir mutation
    for (const platform of ['win32', 'darwin'] as const) {
      const engine = new AddonLifecycleEngine(fs, { targetPlatform: platform });
      await assert.rejects(
        () =>
          engine.prepareLaunch('/game', [
            { manifest: addonA, installDir: '/addons/a' },
            { manifest: addonB, installDir: '/addons/b' },
          ]),
        (err: unknown) =>
          err instanceof ShimFileCollisionError &&
          err.code === 'SHIM_FILE_COLLISION' &&
          err.addonIds[0] === 'addon-a' &&
          err.addonIds[1] === 'addon-b'
      );
      assert.equal(await fs.readFile('/game/Foo.dll', 'utf8'), 'vanilla-foo');
      assert.equal(await fs.exists(`/game/${SESSION_FILE_NAME}`), false);
    }

    // linux: Foo.dll vs foo.dll succeeds without collision, then cleans up cleanly
    const linuxEngine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    const plan = await linuxEngine.prepareLaunch('/game', [
      { manifest: addonA, installDir: '/addons/a' },
      { manifest: addonB, installDir: '/addons/b' },
    ]);
    assert.equal(plan.deployedFiles.length, 2);
    assert.equal(await fs.readFile('/game/Foo.dll', 'utf8'), 'shim-a');
    assert.equal(await fs.readFile('/game/foo.dll', 'utf8'), 'shim-b');
    const sessionRaw = JSON.parse((await fs.readFile(`/game/${SESSION_FILE_NAME}`, 'utf8')) as string);
    assert.equal(sessionRaw.status, 'active');

    await linuxEngine.cleanupSession('/game');
    assert.equal(await fs.readFile('/game/Foo.dll', 'utf8'), 'vanilla-foo');
    assert.equal(await fs.exists('/game/foo.dll'), false);
    assert.equal(await fs.exists(`/game/${SESSION_FILE_NAME}`), false);
  });

  it('detects Unicode NFC vs NFD shim collisions with zero mutation', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/game', { recursive: true });
    await fs.mkdir('/addons/nfc', { recursive: true });
    await fs.mkdir('/addons/nfd', { recursive: true });
    await fs.writeFile('/addons/nfc/caf\u00e9.dll', 'a');
    await fs.writeFile('/addons/nfd/cafe\u0301.dll', 'b');

    const engine = new AddonLifecycleEngine(fs, { targetPlatform: 'linux' });
    await assert.rejects(
      () =>
        engine.prepareLaunch('/game', [
          { manifest: makeShimManifest('addon-nfc', ['caf\u00e9.dll']), installDir: '/addons/nfc' },
          { manifest: makeShimManifest('addon-nfd', ['cafe\u0301.dll']), installDir: '/addons/nfd' },
        ]),
      (err: unknown) => err instanceof ShimFileCollisionError
    );
    assert.equal(await fs.exists(`/game/${SESSION_FILE_NAME}`), false);
  });

  it('rejects planted ancestor symlink for non-existent nested target with zero mutation', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/game', { recursive: true });
    await fs.mkdir('/outside', { recursive: true });
    await fs.mkdir('/addons/a/subdir/nested', { recursive: true });
    await fs.writeFile('/addons/a/subdir/nested/shim.dll', 'evil');
    fs.addSymlink('/game/subdir', '/outside');

    const engine = new AddonLifecycleEngine(fs);
    await assert.rejects(
      () =>
        engine.prepareLaunch('/game', [
          { manifest: makeShimManifest('addon-a', ['subdir/nested/shim.dll']), installDir: '/addons/a' },
        ]),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
    assert.equal(await fs.exists(`/game/${SESSION_FILE_NAME}`), false);
    assert.equal(await fs.exists('/outside/nested/shim.dll'), false);
  });

  it('preserves untouched colliding vanilla file on early Phase 4 failure without masking root error', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/game', { recursive: true });
    await fs.mkdir('/addons/a', { recursive: true });
    await fs.writeFile('/game/first.dll', 'vanilla-1');
    await fs.writeFile('/game/second.dll', 'vanilla-2');
    await fs.writeFile('/addons/a/first.dll', 'shim-1');
    await fs.writeFile('/addons/a/second.dll', 'shim-2');

    const rootErr = new Error('copyFile disk full');
    const origCopyFile = fs.copyFile.bind(fs);
    fs.copyFile = async (src, dest) => {
      if (dest.endsWith('first.dll')) {
        throw rootErr;
      }
      return origCopyFile(src, dest);
    };

    const engine = new AddonLifecycleEngine(fs);
    await assert.rejects(
      () =>
        engine.prepareLaunch('/game', [
          { manifest: makeShimManifest('addon-a', ['first.dll', 'second.dll']), installDir: '/addons/a' },
        ]),
      (err: unknown) => err === rootErr
    );

    // first.dll restored from .yumeshelf-bak, second.dll was never backed up and MUST remain intact!
    assert.equal(await fs.readFile('/game/first.dll', 'utf8'), 'vanilla-1');
    assert.equal(await fs.readFile('/game/second.dll', 'utf8'), 'vanilla-2');
    assert.equal(await fs.exists(`/game/${SESSION_FILE_NAME}`), false);
  });

  it('rejects future schemaVersion > 1 and tampered session paths without mutating disk', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/game', { recursive: true });
    await fs.mkdir('/outside', { recursive: true });
    await fs.writeFile('/outside/keep.txt', 'do-not-touch');
    await fs.writeFile('/game/winhttp.dll.yumeshelf-bak', 'vanilla');
    await fs.writeFile(
      `/game/${SESSION_FILE_NAME}`,
      JSON.stringify({ schemaVersion: 2, status: 'active', deployedFiles: [], backedUpFiles: [], createdDirs: [] })
    );

    const engine = new AddonLifecycleEngine(fs);
    await assert.rejects(
      () => engine.cleanupSession('/game'),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_VERSION_UNSUPPORTED'
    );
    await assert.rejects(
      () => engine.recoverCrashedSessions(['/game']),
      (err: unknown) => isAddonError(err) && err.code === 'MANIFEST_VERSION_UNSUPPORTED'
    );
    assert.equal(await fs.exists('/game/winhttp.dll.yumeshelf-bak'), true);

    // Tampered session file with ../../outside/keep.txt
    await fs.writeFile(
      `/game/${SESSION_FILE_NAME}`,
      JSON.stringify({
        schemaVersion: 1,
        status: 'active',
        deployedFiles: ['../../outside/keep.txt'],
        backedUpFiles: [],
        createdDirs: [],
      })
    );
    await assert.rejects(
      () => engine.cleanupSession('/game'),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
    assert.equal(await fs.readFile('/outside/keep.txt', 'utf8'), 'do-not-touch');
  });

  it('recovers corrupted session via iterative symlink-skipping fallback scan even with throwing logger', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/game/sub', { recursive: true });
    await fs.mkdir('/outside', { recursive: true });
    await fs.writeFile('/game/sub/a.dll.yumeshelf-bak', 'vanilla-a');
    await fs.writeFile('/outside/ext.dll.yumeshelf-bak', 'external-bak');
    fs.addSymlink('/game/loop', '/game');
    fs.addSymlink('/game/ext-link', '/outside');
    await fs.writeFile(`/game/${SESSION_FILE_NAME}`, '{truncated-json');

    const throwingLogger: AddonLogger = {
      warn() {
        throw new Error('logger boom');
      },
    };

    const engine = new AddonLifecycleEngine(fs, { logger: throwingLogger });
    await engine.recoverCrashedSessions(['/game']);

    assert.equal(await fs.readFile('/game/sub/a.dll', 'utf8'), 'vanilla-a');
    assert.equal(await fs.exists('/game/sub/a.dll.yumeshelf-bak'), false);
    assert.equal(await fs.exists('/outside/ext.dll.yumeshelf-bak'), true);
    assert.equal(await fs.exists('/outside/ext.dll'), false);
    assert.equal(await fs.exists(`/game/${SESSION_FILE_NAME}`), false);
  });

  it('deploys and cleans up shim files on Windows drive-letter paths without containment false positives', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('C:/Games/TestGame', { recursive: true });
    await fs.writeFile('C:/Games/TestGame/version.dll', 'vanilla-dll');
    await fs.mkdir('C:/Users/Alice/addons/shim-a/sub', { recursive: true });
    await fs.writeFile('C:/Users/Alice/addons/shim-a/version.dll', 'shim-dll');
    await fs.writeFile('C:/Users/Alice/addons/shim-a/sub/plugin.dll', 'plugin-dll');

    const engine = new AddonLifecycleEngine(fs, { targetPlatform: 'win32' });
    const plan = await engine.prepareLaunch('C:\\Games\\TestGame', [
      {
        installDir: 'C:\\Users\\Alice\\addons\\shim-a',
        manifest: makeShimManifest('shim-a', ['version.dll', 'sub/plugin.dll']),
      },
    ]);

    assert.deepEqual(plan.deployedFiles, [
      'C:/Games/TestGame/version.dll',
      'C:/Games/TestGame/sub/plugin.dll',
    ]);
    assert.equal(await fs.readFile('C:/Games/TestGame/version.dll', 'utf8'), 'shim-dll');
    assert.equal(await fs.readFile('C:/Games/TestGame/sub/plugin.dll', 'utf8'), 'plugin-dll');

    await engine.cleanupSession('C:\\Games\\TestGame');
    assert.equal(await fs.readFile('C:/Games/TestGame/version.dll', 'utf8'), 'vanilla-dll');
    assert.equal(await fs.exists('C:/Games/TestGame/sub/plugin.dll'), false);
    assert.equal(await fs.exists('C:/Games/TestGame/sub'), false);
    assert.equal(await fs.exists(`C:/Games/TestGame/${SESSION_FILE_NAME}`), false);
  });
});
