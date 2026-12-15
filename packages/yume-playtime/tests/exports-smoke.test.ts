import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

test('built ESM and CJS dist entrypoints export and execute core functions', async () => {
  const esm = await import('../dist/index.js');
  const require = createRequire(import.meta.url);
  const cjs = require('../dist/index.cjs');

  for (const [label, mod] of [
    ['ESM', esm],
    ['CJS', cjs]
  ] as const) {
    assert.equal(mod.getHelperExeName('win32'), 'playtime-helper.exe', `${label} getHelperExeName`);

    const normalized = mod.normalizeSessionJournal(
      { sessionId: 'smoke-1', gameKey: 'g1', status: 'running' },
      '/tmp/smoke-1.json'
    );
    assert.equal(normalized.sessionId, 'smoke-1', `${label} normalizeSessionJournal`);
    assert.equal(normalized.gameKey, 'g1', `${label} normalizeSessionJournal gameKey`);

    const manager = mod.createHeadlessPlaytimeSessionManager({
      sessionsDir: '/tmp/yume-playtime-smoke-sessions',
      dbFilePath: '/tmp/yume-playtime-smoke-db.json',
      helperLogPath: '/tmp/yume-playtime-smoke-helper.log',
      resolveHelperPath: () => '/tmp/playtime-helper',
      finalizeSession: async () => ({ committed: true })
    });
    try {
      assert.equal(typeof manager.initialize, 'function', `${label} manager.initialize`);
      assert.equal(manager.isGameActive('g1'), false, `${label} manager.isGameActive`);
    } finally {
      manager.dispose();
    }
  }
});
