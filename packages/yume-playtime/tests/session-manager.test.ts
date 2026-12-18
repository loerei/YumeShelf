import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  createHeadlessPlaytimeSessionManager,
  normalizeSessionJournal,
  spawnPlaytimeHelper,
  writeSessionJournal,
  type HeadlessPlaytimeRuntimeSnapshot,
  type PlaytimeErrorLogMeta,
  type PlaytimeLaunchParameters,
  type PlaytimeLogger
} from '../src/index.ts';

// ---------------------------------------------------------------------------
// Compile-time type contract assertions (verified by tsc --noEmit -p tsconfig.test.json)
// ---------------------------------------------------------------------------
type AssertExact<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never;

interface CustomLaunchParams extends PlaytimeLaunchParameters {
  readonly customToken: string;
}

function _typeContracts(): void {
  const typedManager = createHeadlessPlaytimeSessionManager<CustomLaunchParams>({
    sessionsDir: '/tmp/sessions',
    dbFilePath: '/tmp/db.json',
    helperLogPath: '/tmp/helper.log',
    resolveHelperPath: () => '/tmp/playtime-helper',
    finalizeSession: async () => ({ committed: true })
  });

  typedManager.registerSessionLifecycleHook({
    onBeforeLaunch(ctx) {
      const _check: AssertExact<typeof ctx.launchParams, CustomLaunchParams> = true;
      void _check;
      const _token: string = ctx.launchParams.customToken;
      void _token;
    }
  });

  void typedManager.launchTrackedGame('g1', '/games/g1.exe', {
    command: '/games/g1.exe',
    args: [],
    cwd: '/games',
    env: {},
    runnerMode: 'native',
    targetPlatform: 'windows',
    customToken: 'abc'
  });

  // readonly immutability checks
  const meta: PlaytimeErrorLogMeta = { phase: 'launch-rollback' };
  // @ts-expect-error PlaytimeErrorLogMeta.phase is readonly
  meta.phase = 'session-terminated';

  const snapshot: HeadlessPlaytimeRuntimeSnapshot = typedManager.getRuntimeSnapshot();
  // @ts-expect-error HeadlessPlaytimeRuntimeSnapshot.journals is readonly
  snapshot.journals = [];

  // Invalid option / union rejection checks
  // @ts-expect-error Missing required sessionsDir and finalizeSession
  createHeadlessPlaytimeSessionManager({
    dbFilePath: '/tmp/db.json',
    helperLogPath: '/tmp/helper.log',
    resolveHelperPath: () => '/tmp/playtime-helper'
  });

  const _badPlatform: PlaytimeLaunchParameters = {
    command: '/games/g1',
    args: [],
    cwd: '/games',
    env: {},
    runnerMode: 'native',
    // @ts-expect-error targetPlatform only allows 'windows' | 'linux'
    targetPlatform: 'darwin'
  };
  void _badPlatform;

  const _badPhase: PlaytimeErrorLogMeta = {
    // @ts-expect-error phase only allows 'launch-rollback' | 'session-terminated'
    phase: 'unknown'
  };
  void _badPhase;
}
void _typeContracts;

// ---------------------------------------------------------------------------
// Runtime unit tests
// ---------------------------------------------------------------------------

test('lifecycle hooks execute FIFO onBeforeLaunch, LIFO rollback on failure, and log raw error chains', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-hooks-'));
  const errorLogs: Array<{ message: string; meta?: PlaytimeErrorLogMeta }> = [];
  const logger: PlaytimeLogger = {
    error(message, meta) {
      errorLogs.push({ message, meta });
    }
  };
  const manager = createHeadlessPlaytimeSessionManager({
    sessionsDir: tempDir,
    dbFilePath: path.join(tempDir, 'db.json'),
    helperLogPath: path.join(tempDir, 'helper.log'),
    resolveHelperPath: () => '/fake/helper',
    finalizeSession: async () => ({ committed: true }),
    logger,
    spawnHelper: () => {
      throw new Error('spawn boom');
    }
  });

  try {
    const order: string[] = [];
    const rollbackRootCause = new Error('root rollback cause');
    const rollbackError = new Error('rollback hook failed', { cause: rollbackRootCause });

    const unsub1 = manager.registerSessionLifecycleHook({
      onBeforeLaunch(ctx) {
        order.push('before-1');
        assert.equal(manager.isGameActive(ctx.gameKey), true);
        return {
          launchArgs: ['--first'],
          launchEnv: JSON.parse('{"HOOK_ONE":"1","__proto__":"evil"}')
        };
      },
      onSessionTerminated() {
        order.push('rollback-1');
        throw rollbackError;
      }
    });

    manager.registerSessionLifecycleHook({
      onBeforeLaunch(ctx) {
        order.push('before-2');
        assert.deepEqual(ctx.launchParams.args, ['--base', '--first']);
        assert.equal(ctx.launchParams.env.HOOK_ONE, '1');
        assert.equal(Object.prototype.hasOwnProperty.call(ctx.launchParams.env, '__proto__'), false);
        return { launchArgs: ['--second'] };
      },
      onSessionTerminated() {
        order.push('rollback-2');
      }
    });

    await assert.rejects(
      () =>
        manager.launchTrackedGame('game-1', '/games/g1/game.exe', {
          command: '/games/g1/game.exe',
          args: ['--base'],
          cwd: '/games/g1',
          env: {},
          runnerMode: 'native',
          targetPlatform: 'linux'
        }),
      /spawn boom/
    );

    assert.deepEqual(order, ['before-1', 'before-2', 'rollback-2', 'rollback-1']);
    assert.equal(manager.isGameActive('game-1'), false);

    const hookLog = errorLogs.find((e) => e.message === 'onSessionTerminated hook failed:');
    assert.ok(hookLog);
    assert.equal(hookLog.meta?.gameKey, 'game-1');
    assert.equal(hookLog.meta?.phase, 'launch-rollback');
    assert.ok(hookLog.meta?.error instanceof Error);
    assert.ok((hookLog.meta?.error as Error).cause instanceof Error);

    // Idempotent unsubscribe
    unsub1();
    unsub1();
  } finally {
    manager.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('recovery quarantines unmatched journals, logs raw errors on commit failure, and overlayGames reflects active playtime', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-recover-'));
  const errorLogs: Array<{ message: string; meta?: PlaytimeErrorLogMeta }> = [];
  const logger: PlaytimeLogger = {
    error(message, meta) {
      errorLogs.push({ message, meta });
    }
  };

  let mode: 'not-found' | 'throw' = 'not-found';
  const commitBoom = new Error('db write failed');
  const manager = createHeadlessPlaytimeSessionManager({
    sessionsDir: tempDir,
    dbFilePath: path.join(tempDir, 'db.json'),
    helperLogPath: path.join(tempDir, 'helper.log'),
    resolveHelperPath: () => '/fake/helper',
    finalizeSession: async () => {
      if (mode === 'not-found') {
        return { committed: false, reason: 'game-not-found' };
      }
      throw commitBoom;
    },
    logger
  });

  try {
    const unmatchedPath = path.join(tempDir, 'unmatched-1.json');
    await writeSessionJournal(
      unmatchedPath,
      normalizeSessionJournal(
        {
          sessionId: 'unmatched-1',
          gameKey: 'missing-game',
          status: 'pending_commit',
          accruedMs: 1500
        },
        unmatchedPath
      )
    );

    await manager.refreshSessions({ recover: true, emit: false });
    const quarantinedStat = await fs.stat(path.join(tempDir, 'unmatched', 'unmatched-1.json'));
    assert.equal(quarantinedStat.isFile(), true);

    mode = 'throw';
    const failPath = path.join(tempDir, 'fail-1.json');
    await writeSessionJournal(
      failPath,
      normalizeSessionJournal(
        {
          sessionId: 'fail-1',
          gameKey: 'broken-game',
          status: 'pending_commit',
          accruedMs: 2500
        },
        failPath
      )
    );

    await manager.refreshSessions({ recover: true, emit: false });
    const commitLog = errorLogs.find((e) => e.message === 'Failed to commit session journal:');
    assert.ok(commitLog);
    assert.equal(commitLog.meta?.sessionId, 'fail-1');
    assert.equal(commitLog.meta?.gameKey, 'broken-game');
    assert.equal(commitLog.meta?.reason, 'pending-commit-finalized');
    assert.equal(commitLog.meta?.error, commitBoom);

    // Active journal + overlayGames
    const now = Date.now();
    const activePath = path.join(tempDir, 'active-1.json');
    await writeSessionJournal(
      activePath,
      normalizeSessionJournal(
        {
          sessionId: 'active-1',
          gameKey: 'g-active',
          status: 'running',
          startedAt: now,
          lastHeartbeatAt: now,
          accruedMs: 3000
        },
        activePath
      )
    );

    await manager.refreshSessions({ recover: false, emit: false });
    const overlaid = manager.overlayGames([
      { gameId: 'g-active', playtime: 1000 },
      { gameId: 'g-idle', playtime: 500 }
    ]);
    assert.equal(overlaid[0].isRunning, true);
    assert.equal(overlaid[0].basePlaytime, 1000);
    assert.equal(overlaid[0].playtime, 4000);
    assert.equal(overlaid[1].isRunning, false);
    assert.equal(overlaid[1].basePlaytime, 500);
  } finally {
    manager.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('throwing onGameStopped/onPlaytimeUpdated callbacks do not block state commit, LIFO termination hooks, or duplicate suppression', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-callback-'));
  const errorLogs: Array<{ message: string; meta?: PlaytimeErrorLogMeta }> = [];
  const callbackBoom = new Error('renderer broadcast exploded');
  let stoppedCount = 0;

  const manager = createHeadlessPlaytimeSessionManager({
    sessionsDir: tempDir,
    dbFilePath: path.join(tempDir, 'db.json'),
    helperLogPath: path.join(tempDir, 'helper.log'),
    resolveHelperPath: () => '/fake/helper',
    finalizeSession: async () => ({ committed: true }),
    onPlaytimeUpdated: () => {
      throw new Error('update callback boom');
    },
    onGameStopped: () => {
      stoppedCount += 1;
      throw callbackBoom;
    },
    logger: {
      error(message, meta) {
        errorLogs.push({ message, meta });
      }
    }
  });

  try {
    const terminatedOrder: string[] = [];
    const termRootCause = new Error('term root cause');
    manager.registerSessionLifecycleHook({
      onSessionTerminated() {
        terminatedOrder.push('first');
        throw new Error('term hook fail', { cause: termRootCause });
      }
    });
    manager.registerSessionLifecycleHook({
      onSessionTerminated() {
        terminatedOrder.push('second');
      }
    });

    const now = Date.now();
    const journalPath = path.join(tempDir, 'cb-1.json');
    await writeSessionJournal(
      journalPath,
      normalizeSessionJournal(
        {
          sessionId: 'cb-1',
          gameKey: 'game-cb',
          status: 'running',
          startedAt: now,
          lastHeartbeatAt: now,
          accruedMs: 1000
        },
        journalPath
      )
    );

    await manager.refreshSessions({ recover: false, emit: true });
    assert.equal(manager.isGameActive('game-cb'), true);

    await fs.unlink(journalPath);
    await manager.refreshSessions({ recover: false, emit: true });

    assert.equal(manager.isGameActive('game-cb'), false);
    assert.deepEqual(terminatedOrder, ['second', 'first']);
    assert.equal(stoppedCount, 1);

    const cbLog = errorLogs.find(
      (e) => e.message === 'Session event callback failed:' && e.meta?.error === callbackBoom
    );
    assert.ok(cbLog);
    assert.equal(cbLog.meta?.gameKey, 'game-cb');

    const termLog = errorLogs.find(
      (e) => e.message === 'onSessionTerminated hook failed:' && e.meta?.phase === 'session-terminated'
    );
    assert.ok(termLog);
    assert.ok(termLog.meta?.error instanceof Error);
    assert.ok((termLog.meta?.error as Error).cause instanceof Error);

    // Subsequent refresh must not re-emit onGameStopped
    await manager.refreshSessions({ recover: false, emit: true });
    assert.equal(stoppedCount, 1);
  } finally {
    manager.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('dispose() during in-flight initialize() prevents leaking refreshTimer intervals', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-dispose-'));
  let readdirCalls = 0;
  let resolveReaddir!: () => void;
  const readdirGate = new Promise<void>((resolve) => {
    resolveReaddir = resolve;
  });

  const refreshIntervalMs = 1000;
  const manager = createHeadlessPlaytimeSessionManager({
    sessionsDir: tempDir,
    dbFilePath: path.join(tempDir, 'db.json'),
    helperLogPath: path.join(tempDir, 'helper.log'),
    resolveHelperPath: () => '/fake/helper',
    finalizeSession: async () => ({ committed: true }),
    refreshIntervalMs,
    fs: {
      mkdir: fs.mkdir,
      rename: fs.rename,
      readdir: (async (...args: Parameters<typeof fs.readdir>) => {
        readdirCalls += 1;
        await readdirGate;
        return fs.readdir(...args);
      }) as typeof fs.readdir
    }
  });

  try {
    const initPromise = manager.initialize();
    // Wait a microtask so initialize() enters readdir
    await Promise.resolve();
    manager.dispose();
    resolveReaddir();
    await initPromise;

    const callsAfterInit = readdirCalls;
    t.mock.timers.tick(refreshIntervalMs * 3);
    await Promise.resolve();
    assert.equal(readdirCalls, callsAfterInit);
  } finally {
    manager.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('omitting logger produces zero console.log or console.error calls', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yume-playtime-silent-'));
  const logMock = t.mock.method(console, 'log', () => {});
  const errMock = t.mock.method(console, 'error', () => {});

  const manager = createHeadlessPlaytimeSessionManager({
    sessionsDir: tempDir,
    dbFilePath: path.join(tempDir, 'db.json'),
    helperLogPath: path.join(tempDir, 'helper.log'),
    resolveHelperPath: () => '/fake/helper',
    finalizeSession: async () => {
      throw new Error('silent commit failure');
    }
  });

  try {
    const journalPath = path.join(tempDir, 'silent-1.json');
    await writeSessionJournal(
      journalPath,
      normalizeSessionJournal(
        { sessionId: 'silent-1', gameKey: 'g-silent', status: 'pending_commit', accruedMs: 500 },
        journalPath
      )
    );
    await manager.refreshSessions({ recover: true, emit: false });
    assert.equal(logMock.mock.callCount(), 0);
    assert.equal(errMock.mock.callCount(), 0);
  } finally {
    manager.dispose();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('spawnPlaytimeHelper passes hardened spawn options, calls unref(), and logs child error events without crashing', () => {
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 4242,
    unrefCalled: false,
    unref() {
      this.unrefCalled = true;
      return this;
    }
  });

  let capturedCommand = '';
  let capturedArgs: readonly string[] = [];
  let capturedOptions: Record<string, unknown> = {};
  const errorLogs: Array<{ message: string; meta?: PlaytimeErrorLogMeta }> = [];

  const spawnImpl = ((
    command: string,
    args: readonly string[],
    options: Record<string, unknown>
  ) => {
    capturedCommand = command;
    capturedArgs = args;
    capturedOptions = options;
    return fakeChild as unknown as ChildProcess;
  }) as unknown as typeof import('node:child_process').spawn;

  const journalPath = '/tmp/session-42.json';
  const pid = spawnPlaytimeHelper(
    {
      helperPath: '/fake/playtime-helper',
      dbFilePath: '/tmp/db.json',
      helperLogPath: '/tmp/helper.log',
      logger: {
        error(message, meta) {
          errorLogs.push({ message, meta });
        }
      },
      spawnImpl
    },
    'launch',
    journalPath
  );

  assert.equal(pid, 4242);
  assert.equal(capturedCommand, '/fake/playtime-helper');
  assert.deepEqual(capturedArgs, [
    'launch',
    '--journal',
    journalPath,
    '--db',
    '/tmp/db.json',
    '--log',
    '/tmp/helper.log'
  ]);
  assert.deepEqual(capturedOptions, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    // Regression guard: windowsHide: true hides child Game.exe windows on Windows via SW_HIDE inheritance.
    windowsHide: false
  });
  assert.equal(fakeChild.unrefCalled, true);

  const spawnErr = new Error('ENOENT spawn failure');
  fakeChild.emit('error', spawnErr);
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0].message, `Playtime helper process error (${journalPath}):`);
  assert.equal(errorLogs[0].meta?.filePath, journalPath);
  assert.equal(errorLogs[0].meta?.error, spawnErr);
});
