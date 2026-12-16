import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SESSION_SCHEMA_VERSION,
  STALE_LAUNCHING_THRESHOLD_MS,
  STALE_RUNNING_HEARTBEAT_THRESHOLD_MS,
  aggregateActiveGameState,
  isActiveJournal,
  isTransientSessionReadError,
  normalizeSessionJournal,
  readSessionJournal,
  removeSessionJournal,
  resolveSafeSessionId,
  writeSessionJournal,
  type SessionJournal
} from '../src/index.ts';

test('normalizeSessionJournal enforces schema defaults and strips prototype-pollution env keys', () => {
  const pollutedEnv = JSON.parse(
    '{"SAFE_KEY":"ok","__proto__":"bad","constructor":"bad","prototype":"bad"}'
  );
  const journal = normalizeSessionJournal(
    {
      sessionId: 'sess-1',
      gameKey: 'game-a',
      exePath: '/games/a/game.exe',
      cwd: '/games/a',
      status: 'running',
      accruedMs: -50,
      env: pollutedEnv,
      targetPlatform: 'linux'
    },
    '/tmp/sess-1.json'
  );

  assert.equal(journal.schemaVersion, SESSION_SCHEMA_VERSION);
  assert.equal(journal.sessionId, 'sess-1');
  assert.equal(journal.accruedMs, 0);
  assert.equal(journal.targetPlatform, 'linux');
  assert.deepEqual(journal.env, { SAFE_KEY: 'ok' });
  assert.equal(Object.prototype.hasOwnProperty.call(journal.env, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(journal.env, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(journal.env, 'prototype'), false);

  assert.throws(() => normalizeSessionJournal(null, '/tmp/bad.json'), /expected plain object/);
  assert.throws(() => normalizeSessionJournal([], '/tmp/bad.json'), /expected plain object/);
});

test('resolveSafeSessionId rejects path traversal and falls back to safe filename or generated id', () => {
  assert.equal(resolveSafeSessionId('valid_id-1.0', '/tmp/other.json'), 'valid_id-1.0');
  assert.equal(resolveSafeSessionId('../escape', '/tmp/fallback-id.json'), 'fallback-id');
  assert.match(resolveSafeSessionId('..', '/tmp/..json'), /^invalid-\d+-[a-f0-9-]+$/);
});

test('isActiveJournal enforces launching and running staleness thresholds', () => {
  const now = 1_000_000;
  const freshLaunching = normalizeSessionJournal(
    { sessionId: 's1', gameKey: 'g1', status: 'launching', startedAt: now - 1000 },
    '/tmp/s1.json'
  );
  const staleLaunching = normalizeSessionJournal(
    {
      sessionId: 's2',
      gameKey: 'g1',
      status: 'launching',
      startedAt: now - STALE_LAUNCHING_THRESHOLD_MS - 1
    },
    '/tmp/s2.json'
  );
  const freshRunning = normalizeSessionJournal(
    {
      sessionId: 's3',
      gameKey: 'g1',
      status: 'running',
      startedAt: now - 120_000,
      lastHeartbeatAt: now - 1000
    },
    '/tmp/s3.json'
  );
  const staleRunning = normalizeSessionJournal(
    {
      sessionId: 's4',
      gameKey: 'g1',
      status: 'running',
      startedAt: now - 120_000,
      lastHeartbeatAt: now - STALE_RUNNING_HEARTBEAT_THRESHOLD_MS - 1
    },
    '/tmp/s4.json'
  );
  const completed = normalizeSessionJournal(
    { sessionId: 's5', gameKey: 'g1', status: 'completed' },
    '/tmp/s5.json'
  );

  assert.equal(isActiveJournal(freshLaunching, now), true);
  assert.equal(isActiveJournal(staleLaunching, now), false);
  assert.equal(isActiveJournal(freshRunning, now), true);
  assert.equal(isActiveJournal(staleRunning, now), false);
  assert.equal(isActiveJournal(completed, now), false);
});

test('isTransientSessionReadError classifies transient fs errors and SyntaxError', () => {
  for (const code of ['ENOENT', 'EBUSY', 'EPERM', 'EACCES']) {
    const err = Object.assign(new Error(code), { code });
    assert.equal(isTransientSessionReadError(err), true);
  }
  assert.equal(isTransientSessionReadError(new SyntaxError('Unexpected end of JSON input')), true);
  assert.equal(isTransientSessionReadError(Object.assign(new Error('EINVAL'), { code: 'EINVAL' })), false);
  assert.equal(isTransientSessionReadError(null), false);
});

test('writeSessionJournal, readSessionJournal, removeSessionJournal, and aggregateActiveGameState round-trip cleanly', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-journal-'));
  try {
    const filePath = path.join(tempDir, 'nested', 's-1.json');
    const now = Date.now();
    const payload: SessionJournal = normalizeSessionJournal(
      {
        sessionId: 's-1',
        gameKey: 'game-1',
        exePath: '/games/g1/game.exe',
        cwd: '/games/g1',
        status: 'running',
        startedAt: now,
        lastHeartbeatAt: now,
        accruedMs: 4200
      },
      filePath
    );

    await writeSessionJournal(filePath, payload);
    const loaded = await readSessionJournal(filePath);
    assert.equal(loaded.sessionId, 's-1');
    assert.equal(loaded.accruedMs, 4200);
    assert.equal(loaded.schemaVersion, SESSION_SCHEMA_VERSION);

    const state = aggregateActiveGameState([loaded], now + 100);
    assert.deepEqual(state.get('game-1'), {
      active: true,
      accruedMs: 4200,
      sessionIds: ['s-1']
    });

    await removeSessionJournal(filePath);
    await removeSessionJournal(filePath); // idempotent on ENOENT
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
