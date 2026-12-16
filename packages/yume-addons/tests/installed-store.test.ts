import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  type InstalledAddonRecord,
} from '../dist/index.js';

function makeRecord(overrides: Partial<InstalledAddonRecord> = {}): InstalledAddonRecord {
  return {
    id: 'luna-translator',
    version: '1.0.0',
    installedAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    autoUpdate: true,
    installDir: '/addons/luna-translator',
    ...overrides,
  };
}

describe('InstalledAddonStore.setExternalExecutablePath', () => {
  it('persists externalExecutablePath in installed.json, survives store.load(), removes property on null, and no-ops for unknown IDs', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons', { recursive: true });
    const store = new InstalledAddonStore('/addons/installed.json', fs);

    await store.upsert(makeRecord());

    // (1) Set path and verify persistence across load()
    const afterSet = await store.setExternalExecutablePath(
      'luna-translator',
      'C:/Tools/LunaTranslator/LunaTranslator.exe'
    );
    assert.equal(
      afterSet.addons[0]?.externalExecutablePath,
      'C:/Tools/LunaTranslator/LunaTranslator.exe'
    );

    const reloadedAfterSet = await store.load();
    assert.equal(
      reloadedAfterSet.addons[0]?.externalExecutablePath,
      'C:/Tools/LunaTranslator/LunaTranslator.exe'
    );

    // (2) Pass null -> removes property cleanly (not persisted as null or undefined key)
    const afterClear = await store.setExternalExecutablePath('luna-translator', null);
    assert.equal('externalExecutablePath' in afterClear.addons[0], false);

    const rawJson = String(await fs.readFile('/addons/installed.json', 'utf8'));
    assert.equal(rawJson.includes('externalExecutablePath'), false);

    const reloadedAfterClear = await store.load();
    assert.equal('externalExecutablePath' in reloadedAfterClear.addons[0], false);

    // (3) Unknown id is a safe no-op
    const afterUnknown = await store.setExternalExecutablePath('non-existent-addon', '/bin/tool');
    assert.equal(afterUnknown.addons.length, 1);
    assert.equal(afterUnknown.addons[0].id, 'luna-translator');
    assert.equal('externalExecutablePath' in afterUnknown.addons[0], false);
  });
});
