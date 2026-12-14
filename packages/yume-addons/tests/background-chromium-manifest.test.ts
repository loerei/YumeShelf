import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mapStoredEngineToCompatibilityInput,
  matchesEngineCompatibility,
} from '@yumeshelf/engine';
import {
  AddonLifecycleEngine,
  InMemoryAddonFileSystem,
  SESSION_FILE_NAME,
  parseAddonManifest,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const ADDON_DIR = path.join(REPO_ROOT, 'docs', 'addons', 'background-chromium');
const MANIFEST_PATH = path.join(ADDON_DIR, 'manifest.json');
const REGISTRY_ENTRY_PATH = path.join(ADDON_DIR, 'registry-entry.json');

const EXPECTED_LAUNCH_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
] as const;

describe('staged background-chromium add-on manifest & lifecycle', () => {
  it('parses manifest.json and registry-entry.json with identical normalized output and exact contract', async () => {
    const manifestRaw = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8')) as unknown;
    const registryEntryRaw = JSON.parse(await fs.readFile(REGISTRY_ENTRY_PATH, 'utf8')) as unknown;

    const manifest = parseAddonManifest(manifestRaw);
    const registryEntry = parseAddonManifest(registryEntryRaw);

    assert.deepEqual(manifest, registryEntry);
    assert.equal(manifest.manifestVersion, 1);
    assert.equal(manifest.id, 'background-chromium');
    assert.equal(manifest.name, 'Background Runner (Chromium / NW.js)');
    assert.equal(manifest.version, '1.0.0');
    assert.equal(manifest.author, 'YumeShelf');
    assert.equal(manifest.category, 'utility');
    assert.equal(manifest.strategy, 'launch-args');
    assert.deepEqual(manifest.engineCompatibility, [
      { tag: 'RPGM', variants: ['mv', 'mz'] },
      'HTML',
    ]);
    assert.deepEqual(manifest.launchArgs, EXPECTED_LAUNCH_ARGS);
    assert.equal(
      manifest.readmeUrl,
      'https://raw.githubusercontent.com/yumeshelf/addon-background-chromium/main/README.md'
    );
  });

  it('matches compatible Chromium/NW.js engines and rejects incompatible or unknown engines', async () => {
    const manifestRaw = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8')) as unknown;
    const manifest = parseAddonManifest(manifestRaw);

    for (const compatibleEngine of ['RPG Maker MV', 'RPG Maker MZ', 'HTML / WebGL', 'HTML']) {
      const input = mapStoredEngineToCompatibilityInput(compatibleEngine);
      assert.equal(
        matchesEngineCompatibility(input, manifest.engineCompatibility),
        true,
        `Expected ${compatibleEngine} to match background-chromium compatibility`
      );
    }

    for (const incompatibleEngine of ['Unity', 'RPG Maker VX Ace', 'Wolf RPG', 'Godot', 'Unknown', null]) {
      const input = mapStoredEngineToCompatibilityInput(incompatibleEngine);
      assert.equal(
        matchesEngineCompatibility(input, manifest.engineCompatibility),
        false,
        `Expected ${String(incompatibleEngine)} to be rejected by background-chromium compatibility`
      );
    }
  });

  it('merges the 3 launchArgs in order across win32, linux, and darwin with zero filesystem mutations', async () => {
    const manifestRaw = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8')) as unknown;
    const manifest = parseAddonManifest(manifestRaw);

    for (const targetPlatform of ['win32', 'linux', 'darwin'] as const) {
      const memFs = new InMemoryAddonFileSystem();
      await memFs.mkdir('/game', { recursive: true });
      await memFs.writeFile('/game/package.json', '{"name":"demo"}');

      const engine = new AddonLifecycleEngine(memFs, { targetPlatform });
      const plan = await engine.prepareLaunch('/game', [
        { manifest, installDir: '/addons/background-chromium' },
      ]);

      assert.deepEqual(plan.launchArgs, EXPECTED_LAUNCH_ARGS);
      assert.deepEqual(plan.deployedFiles, []);
      assert.deepEqual(plan.companions, []);
      assert.equal(await memFs.exists(`/game/${SESSION_FILE_NAME}`), false);
      assert.deepEqual(await memFs.readdir('/game'), ['package.json']);
      assert.equal(await memFs.readFile('/game/package.json', 'utf8'), '{"name":"demo"}');
    }
  });
});
