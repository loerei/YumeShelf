import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  AddonError,
  InMemoryAddonFileSystem,
  MAX_TASK_ERROR_CHARS,
  MAX_TASK_STEP_CHARS,
  NodeAddonFileSystem,
  TaskRunnerService,
  isAddonError,
  type AddonFileStat,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
  type AddonTaskRuntime,
  type TaskEnqueueRequest,
  type TaskSpawnOptions,
} from '../dist/index.js';

interface MockChild extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

function createMockChild(pid: number | null = 4242): MockChild {
  const ee = new EventEmitter() as MockChild;
  ee.pid = pid === null ? undefined : pid;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.kill = () => true;
  return ee;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function makeSeededFs(): Promise<InMemoryAddonFileSystem> {
  const fs = new InMemoryAddonFileSystem();
  await fs.mkdir('/addons/translator/bin', { recursive: true });
  await fs.writeFileAtomic('/addons/translator/bin/tool', Buffer.from('bin'));
  return fs;
}

function makeRequest(overrides: Partial<TaskEnqueueRequest> = {}): TaskEnqueueRequest {
  return {
    gameKey: 'f95:100',
    gameName: 'Test Game',
    addonId: 'rpgm-pre-translator',
    addonName: 'RPGM Pre-Translator',
    actionId: 'pre-translate',
    actionLabel: 'Pre-Translate',
    addonDir: '/addons/translator',
    entryPoint: 'bin/tool',
    args: ['translate', '--dir', '/games/test'],
    progressFormat: 'json-stream',
    ...overrides,
  };
}

describe('TaskRunnerService', () => {
  it('enforces single-active FIFO execution, synchronous enqueue state, monotonic seq, and 100ms progress throttle', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

    const fs = await makeSeededFs();
    const spawned: Array<{ command: string; args: readonly string[]; options: TaskSpawnOptions; child: MockChild }> = [];
    const runner = new TaskRunnerService({
      fs,
      targetPlatform: 'linux',
      spawnFn: (command, args, options) => {
        const child = createMockChild(1000 + spawned.length);
        spawned.push({ command, args, options, child });
        return child as unknown as ChildProcess;
      },
    });

    const events: AddonTaskEvent[] = [];
    runner.onTaskEvent((ev) => events.push(ev));

    const first: AddonTaskRecord = runner.enqueue(makeRequest({ gameKey: 'g1', actionId: 'a1' }));
    // Synchronous state mutation in same JS turn
    assert.equal(runner.hasBlockingTaskForGame('g1'), true);
    assert.equal(runner.hasTaskForAddon('rpgm-pre-translator'), true);

    const second: AddonTaskRecord = runner.enqueue(makeRequest({ gameKey: 'g2', actionId: 'a2' }));
    assert.equal(runner.hasBlockingTaskForGame('g2'), true);

    const snap1: AddonTaskListSnapshot = runner.listTasks();
    assert.equal(snap1.active?.taskId, first.taskId);
    assert.equal(snap1.queued.length, 1);
    assert.equal(snap1.queued[0].taskId, second.taskId);

    await flushMicrotasks();
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].options.shell, false);
    assert.equal(spawned[0].options.windowsHide, true);
    assert.equal(spawned[0].options.detached, true);

    // Emit rapid progress updates within 100ms window
    const c1 = spawned[0].child;
    const beforeProgressCount = events.length;
    c1.stdout.write('{"percent": 10, "step": "Step 1"}\n');
    // First progress emits immediately
    assert.equal(events.length, beforeProgressCount + 1);
    const firstProgressTask = events[events.length - 1].task;
    assert.equal(firstProgressTask.status, 'running');
    if (firstProgressTask.status === 'running') {
      assert.equal(firstProgressTask.percent, 10);
    }

    // Subsequent updates within 100ms are throttled
    t.mock.timers.tick(30);
    c1.stdout.write('{"percent": 20, "step": "Step 2"}\n');
    c1.stdout.write('{"percent": 35, "step": "Step 3"}\n');
    assert.equal(events.length, beforeProgressCount + 1);

    // Advancing past 100ms flushes the latest throttled update
    t.mock.timers.tick(75);
    assert.equal(events.length, beforeProgressCount + 2);
    const throttledTask = events[events.length - 1].task;
    assert.equal(throttledTask.status, 'running');
    if (throttledTask.status === 'running') {
      assert.equal(throttledTask.percent, 35);
      assert.equal(throttledTask.step, 'Step 3');
    }

    // Queue another progress update inside throttle window, then immediately complete
    // Terminal event must emit immediately AND cancel the pending throttle timer
    t.mock.timers.tick(10);
    c1.stdout.write('{"percent": 90, "step": "Almost"}\n');
    c1.exitCode = 0;
    c1.emit('close', 0, null);

    await flushMicrotasks();
    // Second task should now be spawned
    assert.equal(spawned.length, 2);
    assert.equal(runner.listTasks().active?.taskId, second.taskId);
    assert.equal(runner.hasBlockingTaskForGame('g1'), false);
    assert.equal(runner.hasBlockingTaskForGame('g2'), true);

    // Advance timers to verify no stale progress event leaks from completed task 1
    const countBeforeTick = events.length;
    t.mock.timers.tick(200);
    assert.equal(events.length, countBeforeTick);

    // Finish second task
    spawned[1].child.exitCode = 0;
    spawned[1].child.emit('close', 0, null);
    await flushMicrotasks();

    assert.equal(runner.hasTaskForAddon('rpgm-pre-translator'), false);
    assert.equal(runner.listTasks().active, null);
    assert.equal(runner.listTasks().recent.length, 2);

    // Monotonic seq across every emitted event
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i].seq > events[i - 1].seq, `seq must be strictly monotonic at index ${i}`);
      assert.equal(events[i].seq, events[i].task.seq);
    }
  });

  it('verifies win32 default kill-tree via taskkill /PID /T /F and SIGKILL fallback', async () => {
    const fs = await makeSeededFs();
    const spawnCalls: Array<{ command: string; args: readonly string[]; options: TaskSpawnOptions }> = [];
    const processKills: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
    let taskChild!: MockChild;

    const runner = new TaskRunnerService({
      fs,
      targetPlatform: 'win32',
      spawnFn: (command, args, options) => {
        spawnCalls.push({ command, args, options });
        if (command === 'taskkill') {
          const killer = createMockChild(9999);
          queueMicrotask(() => killer.emit('close', 1, null));
          return killer as unknown as ChildProcess;
        }
        taskChild = createMockChild(7777);
        return taskChild as unknown as ChildProcess;
      },
      processKillFn: (pid, signal) => {
        processKills.push({ pid, signal });
      },
    });

    const task = runner.enqueue(makeRequest());
    await flushMicrotasks();

    assert.equal(spawnCalls[0].options.detached, undefined);
    const cancelled = await runner.cancel(task.taskId);
    assert.equal(cancelled, true);

    assert.equal(spawnCalls[1].command, 'taskkill');
    assert.deepEqual(spawnCalls[1].args, ['/PID', '7777', '/T', '/F']);
    assert.equal(spawnCalls[1].options.shell, false);
    assert.equal(spawnCalls[1].options.windowsHide, true);
    // Because taskkill exited with code 1, fallback processKillFn(7777, 'SIGKILL') must fire
    assert.deepEqual(processKills, [{ pid: 7777, signal: 'SIGKILL' }]);

    taskChild.emit('close', null, 'SIGKILL');
    await flushMicrotasks();
    assert.equal(runner.listTasks().recent[0]?.status, 'cancelled');
  });

  it('verifies POSIX default kill-tree SIGTERM -> SIGKILL escalation and timer cleanup on clean exit', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const fs = await makeSeededFs();
    const processKills: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
    const children: MockChild[] = [];

    const runner = new TaskRunnerService({
      fs,
      targetPlatform: 'linux',
      gracefulShutdownTimeoutMs: 5000,
      spawnFn: () => {
        const c = createMockChild(5000 + children.length);
        children.push(c);
        return c as unknown as ChildProcess;
      },
      processKillFn: (pid, signal) => {
        processKills.push({ pid, signal });
      },
    });

    // Case 1: Child ignores SIGTERM -> escalates to SIGKILL at 5000ms
    const t1 = runner.enqueue(makeRequest());
    await flushMicrotasks();

    const cancelPromise1 = runner.cancel(t1.taskId);
    await flushMicrotasks();
    assert.deepEqual(processKills, [{ pid: -5000, signal: 'SIGTERM' }]);

    t.mock.timers.tick(4999);
    assert.equal(processKills.length, 1);

    t.mock.timers.tick(1);
    await cancelPromise1;
    assert.deepEqual(processKills, [
      { pid: -5000, signal: 'SIGTERM' },
      { pid: -5000, signal: 'SIGKILL' },
    ]);
    children[0].emit('close', null, 'SIGKILL');
    await flushMicrotasks();

    // Case 2: Child exits cleanly after SIGTERM -> escalation timer is cleared, SIGKILL never sent
    processKills.length = 0;
    const t2 = runner.enqueue(makeRequest());
    await flushMicrotasks();

    const cancelPromise2 = runner.cancel(t2.taskId);
    await flushMicrotasks();
    assert.deepEqual(processKills, [{ pid: -5001, signal: 'SIGTERM' }]);

    children[1].exitCode = 0;
    children[1].emit('close', 0, null);
    await cancelPromise2;

    t.mock.timers.tick(10_000);
    assert.deepEqual(processKills, [{ pid: -5001, signal: 'SIGTERM' }]);
  });

  it('prevents spawnFn when cancelled or disposed during pending fs.realpath() or resolveEnv()', async () => {
    const baseFs = await makeSeededFs();
    const realpathGate = createDeferred<string>();
    let realpathCalls = 0;
    const gatedFs = {
      ...baseFs,
      realpath: async (p: string) => {
        realpathCalls++;
        if (realpathCalls === 1) {
          return realpathGate.promise;
        }
        return baseFs.realpath(p);
      },
    } as unknown as InMemoryAddonFileSystem;

    let spawnCount = 0;
    const runner = new TaskRunnerService({
      fs: gatedFs,
      spawnFn: () => {
        spawnCount++;
        return createMockChild() as unknown as ChildProcess;
      },
    });

    // Cancel while fs.realpath() is pending (resolveEnv omitted)
    const t1 = runner.enqueue(makeRequest({ resolveEnv: undefined }));
    await runner.cancel(t1.taskId);
    realpathGate.resolve('/addons/translator');
    await flushMicrotasks();

    assert.equal(spawnCount, 0);
    assert.equal(runner.listTasks().recent[0]?.status, 'cancelled');

    // Dispose while resolveEnv() is pending
    const envGate = createDeferred<{ env: Record<string, string>; secretValues: string[] }>();
    const runner2 = new TaskRunnerService({
      fs: baseFs,
      spawnFn: () => {
        spawnCount++;
        return createMockChild() as unknown as ChildProcess;
      },
    });
    runner2.enqueue(makeRequest({ resolveEnv: () => envGate.promise }));
    await flushMicrotasks();
    await runner2.dispose();
    envGate.resolve({ env: { API_KEY: 'secret' }, secretValues: ['secret'] });
    await flushMicrotasks();

    assert.equal(spawnCount, 0);
    assert.equal(runner2.listTasks().recent[0]?.status, 'cancelled');

    // Enqueue after dispose() throws TASK_EXEC_BLOCKED
    assert.throws(
      () => runner2.enqueue(makeRequest()),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_EXEC_BLOCKED'
    );
  });

  it('handles resolveEnv() rejection by failing the task with its errorCode and advancing the FIFO queue', async () => {
    const fs = await makeSeededFs();
    const spawned: MockChild[] = [];
    const runner = new TaskRunnerService({
      fs,
      spawnFn: () => {
        const c = createMockChild(3000 + spawned.length);
        spawned.push(c);
        return c as unknown as ChildProcess;
      },
    });

    const t1 = runner.enqueue(
      makeRequest({
        actionId: 'needs-key',
        resolveEnv: async () => {
          throw new AddonError('TASK_INVALID_INPUT', 'Missing required credential');
        },
      })
    );
    const t2 = runner.enqueue(makeRequest({ actionId: 'second' }));

    await flushMicrotasks();
    assert.equal(spawned.length, 1);
    assert.equal(runner.listTasks().active?.taskId, t2.taskId);
    const failed = runner.listTasks().recent.find((r) => r.taskId === t1.taskId);
    assert.equal(failed?.status, 'failed');
    if (failed?.status === 'failed') {
      assert.equal(failed.errorCode, 'TASK_INVALID_INPUT');
    }

    spawned[0].exitCode = 0;
    spawned[0].emit('close', 0, null);
    await flushMicrotasks();
    assert.equal(runner.listTasks().active, null);
  });

  it('enforces cancellable: false for user cancel() on running task, while cancelByAddon() force-terminates', async () => {
    const fs = await makeSeededFs();
    const killedPids: number[] = [];
    const children: MockChild[] = [];
    const runner = new TaskRunnerService({
      fs,
      spawnFn: () => {
        const c = createMockChild(6000 + children.length);
        children.push(c);
        return c as unknown as ChildProcess;
      },
      killTreeFn: (pid) => {
        killedPids.push(pid);
      },
    });

    const running = runner.enqueue(makeRequest({ addonId: 'addon-a', cancellable: false }));
    const queued = runner.enqueue(makeRequest({ addonId: 'addon-a', cancellable: false }));
    await flushMicrotasks();

    // User cancel on non-cancellable running task is rejected / no-op
    assert.equal(await runner.cancel(running.taskId), false);
    assert.equal(killedPids.length, 0);

    // User cancel on queued task still succeeds even when cancellable === false
    assert.equal(await runner.cancel(queued.taskId), true);
    assert.equal(runner.listTasks().queued.length, 0);

    // cancelByAddon force-terminates regardless of cancellable
    await runner.cancelByAddon('addon-a');
    assert.deepEqual(killedPids, [6000]);
    children[0].emit('close', null, 'SIGKILL');
    await flushMicrotasks();
    assert.equal(runner.hasTaskForAddon('addon-a'), false);
  });

  it('caps stderr tail at 16 KiB, errorMessage at 2048 chars, step at 256 chars, and redacts secrets in public events', async () => {
    const fs = await makeSeededFs();
    let child!: MockChild;
    const runner = new TaskRunnerService({
      fs,
      spawnFn: () => {
        child = createMockChild(8080);
        return child as unknown as ChildProcess;
      },
    });

    const events: AddonTaskEvent[] = [];
    runner.onTaskEvent((ev) => events.push(ev));

    runner.enqueue(
      makeRequest({
        resolveEnv: async () => ({
          env: { SECRET_KEY: 'super-secret-value-123' },
          secretValues: ['super-secret-value-123'],
        }),
      })
    );
    await flushMicrotasks();

    // Feed oversized > 1 KiB step containing secret
    const hugeStep = `key=super-secret-value-123 ` + 'Z'.repeat(1500);
    child.stdout.write(JSON.stringify({ percent: 50, step: hugeStep }) + '\n');

    // Feed recognizable prefix marker, > 64 KiB of filler, and recognizable suffix marker + secret
    child.stderr.write('PREFIX_MARKER_EVICTED\n');
    for (let i = 0; i < 8; i++) {
      child.stderr.write('F'.repeat(10 * 1024));
    }
    child.stderr.write('\nERR_WITH_super-secret-value-123_SUFFIX_MARKER_KEPT\n');

    child.exitCode = 1;
    child.emit('close', 1, null);
    await flushMicrotasks();

    const progressEvent = events.find(
      (e) => e.task.status === 'running' && e.task.step !== null
    );
    assert.ok(progressEvent && progressEvent.task.status === 'running');
    assert.ok((progressEvent.task.step?.length ?? 0) <= MAX_TASK_STEP_CHARS);
    assert.ok(!progressEvent.task.step?.includes('super-secret-value-123'));
    assert.ok(progressEvent.task.step?.includes('[REDACTED]'));

    const terminal = events[events.length - 1].task;
    assert.equal(terminal.status, 'failed');
    if (terminal.status === 'failed') {
      assert.ok(terminal.errorMessage.length <= MAX_TASK_ERROR_CHARS);
      assert.ok(terminal.errorMessage.includes('SUFFIX_MARKER_KEPT'));
      assert.ok(!terminal.errorMessage.includes('PREFIX_MARKER_EVICTED'));
      assert.ok(!terminal.errorMessage.includes('super-secret-value-123'));
      assert.ok(terminal.errorMessage.includes('[REDACTED]'));
    }
  });

  it('recovers from async error (pid undefined), ignores duplicate close after error, handles sync spawnFn throw, and isolates throwing subscribers', async () => {
    const fs = await makeSeededFs();
    let callIdx = 0;
    const children: MockChild[] = [];

    const runner = new TaskRunnerService({
      fs,
      spawnFn: () => {
        callIdx++;
        if (callIdx === 1) {
          const c = createMockChild(null);
          children.push(c);
          return c as unknown as ChildProcess;
        }
        if (callIdx === 2) {
          throw new Error('EACCES sync spawn error');
        }
        const c = createMockChild(9003);
        children.push(c);
        return c as unknown as ChildProcess;
      },
    });

    const receivedByHealthyListener: AddonTaskEvent[] = [];
    let observedActiveOnTerminal: unknown = 'unset';

    // Throwing listener registered first
    runner.onTaskEvent(() => {
      throw new Error('subscriber exploded');
    });
    // Healthy listener registered second, also inspects committed state re-entrantly
    runner.onTaskEvent((ev) => {
      receivedByHealthyListener.push(ev);
      if (ev.task.status === 'failed' && ev.task.actionId === 'first') {
        observedActiveOnTerminal = runner.listTasks().active;
      }
    });

    const t1 = runner.enqueue(makeRequest({ actionId: 'first', gameKey: 'g1' }));
    const t2 = runner.enqueue(makeRequest({ actionId: 'second', gameKey: 'g2' }));
    const t3 = runner.enqueue(makeRequest({ actionId: 'third', gameKey: 'g3' }));

    await flushMicrotasks();
    assert.equal(children.length, 1);
    assert.equal(children[0].pid, undefined);

    // Emit 'error' without 'close' on t1 -> fails t1, advances to t2 (which throws sync), advances to t3
    children[0].emit('error', new Error('spawn ENOENT'));
    await flushMicrotasks();

    // Re-entrant subscriber observed committed active === null on t1 terminal event
    assert.equal(observedActiveOnTerminal, null);

    // Emit 'close' after 'error' on same child -> must NOT emit duplicate terminal event
    const terminalCountBeforeDup = receivedByHealthyListener.filter(
      (e) => e.task.taskId === t1.taskId && (e.task.status === 'failed' || e.task.status === 'completed' || e.task.status === 'cancelled')
    ).length;
    children[0].emit('close', 1, null);
    await flushMicrotasks();
    const terminalCountAfterDup = receivedByHealthyListener.filter(
      (e) => e.task.taskId === t1.taskId && (e.task.status === 'failed' || e.task.status === 'completed' || e.task.status === 'cancelled')
    ).length;
    assert.equal(terminalCountBeforeDup, 1);
    assert.equal(terminalCountAfterDup, 1);

    // t2 failed synchronously, t3 should now be active
    assert.equal(runner.listTasks().active?.taskId, t3.taskId);
    const t2Failed = runner.listTasks().recent.find((r) => r.taskId === t2.taskId);
    assert.equal(t2Failed?.status, 'failed');

    // Finish t3
    children[1].exitCode = 0;
    children[1].emit('close', 0, null);
    await flushMicrotasks();
    assert.equal(runner.listTasks().active, null);
    assert.equal(runner.listTasks().recent.length, 3);
  });

  it('applies redactOutput and URL-encoded secret redaction across progress, errors, and logger calls', async () => {
    const fs = await makeSeededFs();
    const logWarnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
    let child!: MockChild;
    const secret = 'sk-live+key/999';
    const encodedSecret = encodeURIComponent(secret);

    const runner = new TaskRunnerService({
      fs,
      logger: {
        warn: (msg, meta) => logWarnings.push({ msg, meta }),
      },
      redactOutput: (line) => line.replace(/C:\\Users\\alice/gi, '<USER_DIR>'),
      spawnFn: () => {
        child = createMockChild(9191);
        return child as unknown as ChildProcess;
      },
    });

    const events: AddonTaskEvent[] = [];
    runner.onTaskEvent((ev) => events.push(ev));
    runner.onTaskEvent((ev) => {
      if (ev.task.status === 'failed' || (ev.task.status === 'running' && ev.task.step !== null)) {
        throw new Error(`listener leaked ${secret} at C:\\Users\\alice\\app`);
      }
    });

    runner.enqueue(
      makeRequest({
        resolveEnv: async () => ({
          env: { API_KEY: secret },
          secretValues: [secret],
        }),
      })
    );
    await flushMicrotasks();

    child.stdout.write(
      JSON.stringify({ percent: 40, step: `Calling https://api.test/?k=${encodedSecret} from C:\\Users\\alice` }) + '\n'
    );
    child.stderr.write(`Fatal at C:\\Users\\alice with ${encodedSecret} and ${secret}\n`);
    child.exitCode = 1;
    child.emit('close', 1, null);
    await flushMicrotasks();

    const stepEvent = events.find((e) => e.task.status === 'running' && e.task.step !== null);
    assert.ok(stepEvent && stepEvent.task.status === 'running');
    assert.ok(!stepEvent.task.step?.includes(secret));
    assert.ok(!stepEvent.task.step?.includes(encodedSecret));
    assert.ok(!stepEvent.task.step?.includes('alice'));
    assert.ok(stepEvent.task.step?.includes('<USER_DIR>'));

    const failed = events[events.length - 1].task;
    assert.equal(failed.status, 'failed');
    if (failed.status === 'failed') {
      assert.ok(!failed.errorMessage.includes(secret));
      assert.ok(!failed.errorMessage.includes(encodedSecret));
      assert.ok(!failed.errorMessage.includes('alice'));
      assert.ok(failed.errorMessage.includes('<USER_DIR>'));
    }

    // Logger warnings also scrubbed
    assert.ok(logWarnings.length > 0);
    for (const entry of logWarnings) {
      const serialized = JSON.stringify(entry);
      assert.ok(!serialized.includes(secret));
      assert.ok(!serialized.includes('alice'));
    }
  });

  it('resolves Windows drive-letter addonDir entryPoint without cwd corruption', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('C:/Users/Alice/addons/task-win32', { recursive: true });
    await fs.writeFile('C:/Users/Alice/addons/task-win32/worker.exe', 'exe');

    const spawned: string[] = [];
    let child!: MockChild;
    const runner = new TaskRunnerService({
      fs,
      spawnFn: (cmd) => {
        spawned.push(cmd);
        child = createMockChild(9191);
        return child as unknown as ChildProcess;
      },
    });

    const events: AddonTaskEvent[] = [];
    runner.onTaskEvent((ev) => events.push(ev));

    runner.enqueue(
      makeRequest({
        addonId: 'task-win32',
        addonDir: 'C:\\Users\\Alice\\addons\\task-win32',
        entryPoint: 'worker.exe',
      })
    );
    await flushMicrotasks();

    assert.deepEqual(spawned, ['C:/Users/Alice/addons/task-win32/worker.exe']);
    child.exitCode = 0;
    child.emit('close', 0, null);
    await flushMicrotasks();

    const terminal = events[events.length - 1].task;
    assert.equal(terminal.status, 'completed');
    await runner.dispose();
  });

  it('supports direct-launch and wrapper dual execution modes for externalExecutable with strict validation', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/wrap-task', { recursive: true });
    await fs.writeFile('/addons/wrap-task/wrapper.exe', 'wrap');
    await fs.mkdir('/tools/ocr', { recursive: true });
    await fs.writeFile('/tools/ocr/ocr-cli.exe', 'exe');
    await fs.writeFile('/tools/ocr/evil.cmd', '@echo off');
    fs.addSymlink('/tools/ocr/sneaky.exe', '/tools/ocr/evil.cmd');

    const calls: Array<{ cmd: string; shell: boolean; cwd?: string }> = [];
    let child!: MockChild;
    const runner = new TaskRunnerService({
      fs,
      spawnFn: (cmd, _args, opts) => {
        calls.push({ cmd, shell: opts.shell, cwd: opts.cwd });
        child = createMockChild(9200 + calls.length);
        return child as unknown as ChildProcess;
      },
    });

    const events: AddonTaskEvent[] = [];
    runner.onTaskEvent((ev) => events.push(ev));

    // 1. Direct launch mode (entryPoint omitted)
    runner.enqueue(
      makeRequest({
        addonId: 'ext-ocr',
        addonDir: '/addons/ext-ocr',
        entryPoint: undefined,
        externalExecutablePath: '/tools/ocr/ocr-cli.exe',
        externalExecutableSpec: { label: 'OCR', allowedFileNames: ['OCR-CLI.EXE'] },
      })
    );
    await flushMicrotasks();
    assert.deepEqual(calls[0], {
      cmd: '/tools/ocr/ocr-cli.exe',
      shell: false,
      cwd: '/tools/ocr',
    });
    child.exitCode = 0;
    child.emit('close', 0, null);
    await flushMicrotasks();
    assert.equal(events[events.length - 1].task.status, 'completed');

    // 2. Direct launch rejects symlink -> .cmd with EXTERNAL_EXECUTABLE_INVALID
    runner.enqueue(
      makeRequest({
        addonId: 'ext-ocr',
        addonDir: '/addons/ext-ocr',
        entryPoint: undefined,
        externalExecutablePath: '/tools/ocr/sneaky.exe',
      })
    );
    await flushMicrotasks();
    const badTask = events[events.length - 1].task;
    assert.equal(badTask.status, 'failed');
    if (badTask.status === 'failed') {
      assert.equal(badTask.errorCode, 'EXTERNAL_EXECUTABLE_INVALID');
    }

    // 3. Wrapper mode rejects missing required externalExecutablePath with EXTERNAL_EXECUTABLE_MISSING
    runner.enqueue(
      makeRequest({
        addonId: 'wrap-task',
        addonDir: '/addons/wrap-task',
        entryPoint: 'wrapper.exe',
        externalExecutableSpec: { label: 'OCR', required: true },
      })
    );
    await flushMicrotasks();
    const missingTask = events[events.length - 1].task;
    assert.equal(missingTask.status, 'failed');
    if (missingTask.status === 'failed') {
      assert.equal(missingTask.errorCode, 'EXTERNAL_EXECUTABLE_MISSING');
    }

    // 4. Wrapper mode succeeds with valid externalExecutablePath and spawns contained entryPoint
    runner.enqueue(
      makeRequest({
        addonId: 'wrap-task',
        addonDir: '/addons/wrap-task',
        entryPoint: 'wrapper.exe',
        externalExecutablePath: '/tools/ocr/ocr-cli.exe',
        externalExecutableSpec: { label: 'OCR', allowedFileNames: ['ocr-cli.exe'] },
      })
    );
    await flushMicrotasks();
    assert.deepEqual(calls[1], {
      cmd: '/addons/wrap-task/wrapper.exe',
      shell: false,
      cwd: '/addons/wrap-task',
    });
    child.exitCode = 0;
    child.emit('close', 0, null);
    await flushMicrotasks();
    assert.equal(events[events.length - 1].task.status, 'completed');
    await runner.dispose();
  });

  it('short-circuits after first realpath() cancellation without calling second realpath() or spawnFn', async () => {
    const fs = await makeSeededFs();
    const firstRealpathEntered = createDeferred<void>();
    const firstRealpathGate = createDeferred<string>();
    let realpathCalls = 0;
    const origRealpath = fs.realpath.bind(fs);
    fs.realpath = async (p: string) => {
      realpathCalls += 1;
      if (realpathCalls === 1) {
        firstRealpathEntered.resolve();
        return firstRealpathGate.promise;
      }
      return origRealpath(p);
    };

    let spawnCount = 0;
    const runner = new TaskRunnerService({
      fs,
      spawnFn: () => {
        spawnCount += 1;
        return createMockChild() as unknown as ChildProcess;
      },
    });

    const terminalDeferred = createDeferred<AddonTaskRecord>();
    runner.onTaskEvent((ev) => {
      if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
        terminalDeferred.resolve(ev.task);
      }
    });

    try {
      const task = runner.enqueue(makeRequest({ resolveEnv: undefined }));
      await firstRealpathEntered.promise;
      await runner.cancel(task.taskId);
      firstRealpathGate.resolve('/addons/translator');
      const terminal = await terminalDeferred.promise;

      assert.equal(realpathCalls, 1);
      assert.equal(spawnCount, 0);
      assert.equal(terminal.status, 'cancelled');
    } finally {
      await runner.dispose();
    }
  });

  it('emits centralized structured failure logs with sanitized causeCode, stack, causeChain, exitCode/signal, and non-blocking logger isolation', async () => {
    const FIXED_NOW = 1_700_000_000_123;
    const redactUser = (line: string) => line.replace(/C:\\Users\\alice/gi, '<USER_DIR>');

    // 1. Pre-resolveEnv realpath EACCES failure
    {
      const fs = await makeSeededFs();
      const origRealpath = fs.realpath.bind(fs);
      fs.realpath = async (p: string) => {
        if (p.includes('translator')) {
          const eacces = Object.assign(
            new Error('EACCES: permission denied, realpath C:\\Users\\alice\\addons\\translator'),
            { code: 'EACCES' }
          );
          throw eacces;
        }
        return origRealpath(p);
      };

      const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
      const runner = new TaskRunnerService({
        fs,
        nowFn: () => FIXED_NOW,
        redactOutput: redactUser,
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => createMockChild() as unknown as ChildProcess,
      });

      const terminalDeferred = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled') {
          terminalDeferred.resolve(ev.task);
        }
      });

      try {
        const task = runner.enqueue(makeRequest({ env: {} }));
        const terminal = await terminalDeferred.promise;
        assert.equal(terminal.status, 'failed');

        const failLog = warnings.find((w) => w.msg === 'Task execution failed');
        assert.ok(failLog && failLog.meta);
        assert.equal(failLog.meta.operation, 'task.run');
        assert.equal(failLog.meta.taskId, task.taskId);
        assert.equal(failLog.meta.addonId, 'rpgm-pre-translator');
        assert.equal(failLog.meta.actionId, 'pre-translate');
        assert.equal(failLog.meta.gameKey, 'f95:100');
        assert.equal(failLog.meta.runtime, 'native');
        assert.equal(failLog.meta.errorCode, 'PATH_CONTAINMENT_VIOLATION');
        assert.equal(failLog.meta.causeCode, 'EACCES');
        assert.equal(failLog.meta.finishedAt, FIXED_NOW);
        assert.equal(typeof failLog.meta.stack, 'string');
        assert.ok(String(failLog.meta.error).includes('<USER_DIR>'));
        assert.ok(!JSON.stringify(failLog.meta).includes('alice'));
      } finally {
        await runner.dispose();
      }
    }

    // 2. Post-resolveEnv throwing spawnFn: (a) cyclic & 7-deep cause chain + inner [EACCES] + unstringifiable, (b) AddonError omits causeCode
    {
      const fs = await makeSeededFs();
      const secret = 'sk-live+key/999';
      const encodedSecret = encodeURIComponent(secret);
      const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];

      let spawnCall = 0;
      const runner = new TaskRunnerService({
        fs,
        nowFn: () => FIXED_NOW,
        redactOutput: redactUser,
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => {
          spawnCall += 1;
          if (spawnCall === 1) {
            // 7-deep cause chain ending in null-prototype unstringifiable object + inner Error with code EACCES
            const unstringifiable = Object.create(null) as Record<string, unknown>;
            const c6 = new Error(`c6 ${secret}`, { cause: unstringifiable });
            const c5 = new Error(`c5 ${encodedSecret}`, { cause: c6 });
            const c4 = new Error(`c4 C:\\Users\\alice\\deep`, { cause: c5 });
            const c3 = new Error(`c3 ${secret}`, { cause: c4 });
            const c2 = Object.assign(new Error(`inner denied ${encodedSecret} at C:\\Users\\alice`), {
              code: 'EACCES',
              cause: c3,
            });
            const c1 = new Error(`mid ${secret}`, { cause: c2 });
            const outer = new Error(`spawn failed ${secret} ${encodedSecret} C:\\Users\\alice\\bin`, {
              cause: c1,
            });
            throw outer;
          }
          if (spawnCall === 2) {
            // Cyclic cause chain
            const inner = new Error(`cyclic inner ${secret}`);
            const outer = new Error(`cyclic outer ${encodedSecret}`, { cause: inner });
            (inner as { cause?: unknown }).cause = outer;
            throw outer;
          }
          // AddonError thrown by spawnFn
          throw new AddonError('TASK_EXEC_BLOCKED', `addon blocked ${secret}`);
        },
      });

      const terminals: AddonTaskRecord[] = [];
      const allDone = createDeferred<void>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled') {
          terminals.push(ev.task);
          if (terminals.length === 3) {
            allDone.resolve();
          }
        }
      });

      try {
        const resolveEnv = async () => ({ env: { API_KEY: secret }, secretValues: [secret] });
        runner.enqueue(makeRequest({ actionId: 'deep-cause', env: {}, resolveEnv }));
        runner.enqueue(makeRequest({ actionId: 'cyclic-cause', env: {}, resolveEnv }));
        runner.enqueue(makeRequest({ actionId: 'addon-err', env: {}, resolveEnv }));
        await allDone.promise;

        assert.equal(warnings.length, 3);

        // Deep cause chain assertions
        const deepMeta = warnings[0].meta!;
        assert.equal(deepMeta.finishedAt, FIXED_NOW);
        assert.ok(Array.isArray(deepMeta.causeChain));
        const deepChain = deepMeta.causeChain as readonly string[];
        assert.equal(deepChain.length, 5);
        assert.ok(deepChain.some((entry) => entry.includes('[EACCES]')));
        const deepJson = JSON.stringify(deepMeta);
        assert.ok(!deepJson.includes(secret));
        assert.ok(!deepJson.includes(encodedSecret));
        assert.ok(!deepJson.includes('alice'));
        assert.ok(String(deepMeta.error).includes('[REDACTED]'));
        assert.ok(String(deepMeta.error).includes('<USER_DIR>'));
        assert.ok(String(deepMeta.stack).includes('[REDACTED]'));
        assert.ok(String(deepMeta.stack).includes('<USER_DIR>'));
        assert.ok(deepChain.some((entry) => entry.includes('[REDACTED]')));
        assert.ok(deepChain.some((entry) => entry.includes('<USER_DIR>')));

        // Cyclic cause chain terminates cleanly
        const cyclicMeta = warnings[1].meta!;
        assert.equal(cyclicMeta.finishedAt, FIXED_NOW);
        assert.ok(Array.isArray(cyclicMeta.causeChain));
        assert.equal((cyclicMeta.causeChain as readonly string[]).length, 1);
        const cyclicJson = JSON.stringify(cyclicMeta);
        assert.ok(!cyclicJson.includes(secret));
        assert.ok(!cyclicJson.includes(encodedSecret));

        // AddonError preserves errorCode and omits causeCode
        const addonMeta = warnings[2].meta!;
        assert.equal(addonMeta.errorCode, 'TASK_EXEC_BLOCKED');
        assert.equal(addonMeta.causeCode, undefined);
      } finally {
        await runner.dispose();
      }
    }

    // 3. Post-resolveEnv non-zero close(1, null) stderr failure
    {
      const fs = await makeSeededFs();
      const secret = 'sk-live+key/999';
      const encodedSecret = encodeURIComponent(secret);
      const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
      let child!: MockChild;

      const runner = new TaskRunnerService({
        fs,
        nowFn: () => FIXED_NOW,
        redactOutput: redactUser,
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => {
          child = createMockChild(7100);
          return child as unknown as ChildProcess;
        },
      });

      const terminalDeferred = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled') {
          terminalDeferred.resolve(ev.task);
        }
      });

      try {
        runner.enqueue(
          makeRequest({
            env: {},
            resolveEnv: async () => ({ env: { API_KEY: secret }, secretValues: [secret] }),
          })
        );
        await flushMicrotasks();
        child.stderr.write(`Fatal at C:\\Users\\alice with ${secret} and ${encodedSecret}\n`);
        child.exitCode = 1;
        child.emit('close', 1, null);
        const terminal = await terminalDeferred.promise;
        assert.equal(terminal.status, 'failed');

        const failLog = warnings.find((w) => w.msg === 'Task execution failed');
        assert.ok(failLog && failLog.meta);
        assert.equal(failLog.meta.exitCode, 1);
        assert.equal(failLog.meta.signal, null);
        assert.equal(failLog.meta.finishedAt, FIXED_NOW);
        const errStr = String(failLog.meta.error);
        assert.ok(errStr.includes('[REDACTED]'));
        assert.ok(errStr.includes('<USER_DIR>'));
        assert.ok(!errStr.includes(secret));
        assert.ok(!errStr.includes(encodedSecret));
        assert.ok(!errStr.includes('alice'));
      } finally {
        await runner.dispose();
      }
    }

    // 4. Non-blocking throwing logger.warn isolation
    {
      const fs = await makeSeededFs();
      let spawnedCount = 0;
      let secondChild!: MockChild;
      const runner = new TaskRunnerService({
        fs,
        logger: {
          warn: () => {
            throw new Error('logger.warn exploded');
          },
        },
        spawnFn: () => {
          spawnedCount += 1;
          if (spawnedCount === 1) {
            throw new Error('first failed');
          }
          secondChild = createMockChild(7102);
          return secondChild as unknown as ChildProcess;
        },
      });

      const t1Done = createDeferred<AddonTaskRecord>();
      const t2Done = createDeferred<AddonTaskRecord>();
      const t2Spawned = createDeferred<void>();
      let firstTaskId = '';
      let secondTaskId = '';
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'failed' && ev.task.taskId === firstTaskId) {
          t1Done.resolve(ev.task);
        }
        if (ev.task.status === 'running' && ev.task.taskId === secondTaskId) {
          t2Spawned.resolve();
        }
        if (ev.task.status === 'completed' && ev.task.taskId === secondTaskId) {
          t2Done.resolve(ev.task);
        }
      });

      try {
        const t1 = runner.enqueue(makeRequest({ actionId: 'fail-first', env: {} }));
        firstTaskId = t1.taskId;
        const t2 = runner.enqueue(makeRequest({ actionId: 'ok-second', env: {} }));
        secondTaskId = t2.taskId;

        const r1 = await t1Done.promise;
        assert.equal(r1.status, 'failed');
        await t2Spawned.promise;
        await flushMicrotasks();
        secondChild.exitCode = 0;
        secondChild.emit('close', 0, null);
        const r2 = await t2Done.promise;
        assert.equal(r2.status, 'completed');
      } finally {
        await runner.dispose();
      }
    }
  });

  it('catches pre-spawn LineBufferedProgressParser invalid regex in outer try/catch without spawning and advances FIFO queue', async () => {
    const fs = await makeSeededFs();
    const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
    const spawnedArgs: Array<readonly string[]> = [];
    const childrenByArgs = new Map<string, MockChild>();

    const runner = new TaskRunnerService({
      fs,
      redactOutput: (line) => line.replace(/RegExp|LineBufferedProgressParser/gi, '<REDACTED_FRAME>'),
      logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
      spawnFn: (_cmd, args) => {
        spawnedArgs.push(args);
        const c = createMockChild(7150 + spawnedArgs.length);
        childrenByArgs.set(args.join(' '), c);
        return c as unknown as ChildProcess;
      },
    });

    const t1Done = createDeferred<AddonTaskRecord>();
    const t2Done = createDeferred<AddonTaskRecord>();
    const t2Running = createDeferred<void>();
    runner.onTaskEvent((ev) => {
      if (ev.task.actionId === 'bad-regex' && (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled')) {
        t1Done.resolve(ev.task);
      }
      if (ev.task.actionId === 'next-ok' && ev.task.status === 'running') {
        t2Running.resolve();
      }
      if (ev.task.actionId === 'next-ok' && (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled')) {
        t2Done.resolve(ev.task);
      }
    });

    try {
      runner.enqueue(
        makeRequest({
          actionId: 'bad-regex',
          args: ['--bad-regex'],
          progressFormat: 'regex',
          progressRegex: '[',
          env: {},
        })
      );
      runner.enqueue(
        makeRequest({
          actionId: 'next-ok',
          args: ['--next-ok'],
          progressFormat: 'json-stream',
          env: {},
        })
      );

      const r1 = await t1Done.promise;
      assert.equal(r1.status, 'failed');
      if (r1.status === 'failed') {
        assert.equal(r1.errorCode, 'TASK_EXEC_BLOCKED');
      }

      await t2Running.promise;
      await flushMicrotasks();
      assert.equal(
        spawnedArgs.filter((a) => a.includes('--bad-regex')).length,
        0
      );
      assert.equal(
        spawnedArgs.filter((a) => a.includes('--next-ok')).length,
        1
      );

      const failLog = warnings.find((w) => w.msg === 'Task execution failed');
      assert.ok(failLog && failLog.meta);
      assert.equal(typeof failLog.meta.stack, 'string');
      assert.ok(String(failLog.meta.stack).includes('<REDACTED_FRAME>'));

      const nextChild = childrenByArgs.get('--next-ok')!;
      nextChild.exitCode = 0;
      nextChild.emit('close', 0, null);
      const r2 = await t2Done.promise;
      assert.equal(r2.status, 'completed');
    } finally {
      await runner.dispose();
    }
  });

  it('kills unsettled child cleanly in outer try/catch on post-spawn stdout wiring throw across racing close/error, failing killTreeFn, and cancel race', async () => {
    const FIXED_NOW = 1_700_000_000_123;
    const secret = 'sk-post-spawn+secret/1';
    const encodedSecret = encodeURIComponent(secret);
    const redactUser = (line: string) => line.replace(/C:\\Users\\alice/gi, '<USER_DIR>');

    const createThrowingStdoutChild = (pid: number): MockChild => {
      const child = createMockChild(pid);
      child.stdout.on = (() => {
        throw new Error(
          `stdout wiring exploded ${secret} ${encodedSecret} at C:\\Users\\alice\\pipe`
        );
      }) as unknown as typeof child.stdout.on;
      return child;
    };

    // (a) Racing child 'error' and 'close' during kill preserves 'failed' with zero cancelling: true events
    {
      const fs = await makeSeededFs();
      const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
      const killedPids: number[] = [];
      const allEvents: AddonTaskEvent[] = [];
      let spawnedCount = 0;
      let brokenChild!: MockChild;
      let nextChild!: MockChild;

      const runner = new TaskRunnerService({
        fs,
        nowFn: () => FIXED_NOW,
        redactOutput: redactUser,
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => {
          spawnedCount += 1;
          if (spawnedCount === 1) {
            brokenChild = createThrowingStdoutChild(7200);
            return brokenChild as unknown as ChildProcess;
          }
          nextChild = createMockChild(7201);
          return nextChild as unknown as ChildProcess;
        },
        killTreeFn: async (pid) => {
          killedPids.push(pid);
          // Emit racing 'error' and 'close' during kill
          brokenChild.emit('error', new Error('spurious post-kill error'));
          brokenChild.emit('close', 0, null);
          brokenChild.emit('close', null, 'SIGKILL');
        },
      });

      const t1Done = createDeferred<AddonTaskRecord>();
      const t2Done = createDeferred<AddonTaskRecord>();
      const t2Running = createDeferred<void>();
      runner.onTaskEvent((ev) => {
        allEvents.push(ev);
        if (ev.task.actionId === 'broken' && (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled')) {
          t1Done.resolve(ev.task);
        }
        if (ev.task.actionId === 'next' && ev.task.status === 'running') {
          t2Running.resolve();
        }
        if (ev.task.actionId === 'next' && (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled')) {
          t2Done.resolve(ev.task);
        }
      });

      try {
        runner.enqueue(
          makeRequest({
            actionId: 'broken',
            env: {},
            resolveEnv: async () => ({ env: { SECRET: secret }, secretValues: [secret] }),
          })
        );
        runner.enqueue(makeRequest({ actionId: 'next', env: {} }));

        const r1 = await t1Done.promise;
        assert.deepEqual(killedPids, [7200]);
        assert.equal(r1.status, 'failed');
        const cancellingEvents = allEvents.filter(
          (e) => e.task.actionId === 'broken' && e.task.status === 'running' && e.task.cancelling === true
        );
        assert.equal(cancellingEvents.length, 0);

        const failLog = warnings.find((w) => w.msg === 'Task execution failed');
        assert.ok(failLog && failLog.meta);
        assert.ok(String(failLog.meta.error).includes('stdout wiring exploded'));
        assert.ok(String(failLog.meta.error).includes('[REDACTED]'));
        assert.ok(String(failLog.meta.error).includes('<USER_DIR>'));
        assert.ok(String(failLog.meta.stack).includes('[REDACTED]'));
        assert.ok(String(failLog.meta.stack).includes('<USER_DIR>'));
        const serialized = JSON.stringify(failLog.meta);
        assert.ok(!serialized.includes(secret));
        assert.ok(!serialized.includes(encodedSecret));
        assert.ok(!serialized.includes('alice'));

        await t2Running.promise;
        await flushMicrotasks();
        nextChild.exitCode = 0;
        nextChild.emit('close', 0, null);
        const r2 = await t2Done.promise;
        assert.equal(r2.status, 'completed');
      } finally {
        await runner.dispose();
      }
    }

    // (b) Failing killTreeFn: both async rejection AND synchronous throw with zero unhandledRejection
    for (const mode of ['async-reject', 'sync-throw'] as const) {
      const fs = await makeSeededFs();
      const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      let spawnedCount = 0;
      let nextChild!: MockChild;
      const runner = new TaskRunnerService({
        fs,
        nowFn: () => FIXED_NOW,
        redactOutput: redactUser,
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => {
          spawnedCount += 1;
          if (spawnedCount === 1) {
            return createThrowingStdoutChild(7200) as unknown as ChildProcess;
          }
          nextChild = createMockChild(7202);
          return nextChild as unknown as ChildProcess;
        },
        killTreeFn:
          mode === 'async-reject'
            ? async () => {
                throw new Error(
                  `async killTree failed ${secret} ${encodedSecret} C:\\Users\\alice\\kill`
                );
              }
            : () => {
                throw new Error(
                  `sync killTree failed ${secret} ${encodedSecret} C:\\Users\\alice\\kill`
                );
              },
      });

      const t1Done = createDeferred<AddonTaskRecord>();
      const t2Done = createDeferred<AddonTaskRecord>();
      const t2Running = createDeferred<void>();
      runner.onTaskEvent((ev) => {
        if (ev.task.actionId === 'broken' && (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled')) {
          t1Done.resolve(ev.task);
        }
        if (ev.task.actionId === 'next' && ev.task.status === 'running') {
          t2Running.resolve();
        }
        if (ev.task.actionId === 'next' && (ev.task.status === 'failed' || ev.task.status === 'completed' || ev.task.status === 'cancelled')) {
          t2Done.resolve(ev.task);
        }
      });

      try {
        runner.enqueue(
          makeRequest({
            actionId: 'broken',
            env: {},
            resolveEnv: async () => ({ env: { SECRET: secret }, secretValues: [secret] }),
          })
        );
        runner.enqueue(makeRequest({ actionId: 'next', env: {} }));

        const r1 = await t1Done.promise;
        assert.equal(r1.status, 'failed');

        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandledRejections, []);

        const killLog = warnings.find(
          (w) => w.msg === 'Task killTreeFn threw during post-spawn error cleanup'
        );
        assert.ok(killLog && killLog.meta, `Expected killTreeFn warning for mode=${mode}`);
        assert.equal(killLog.meta.timestamp, FIXED_NOW);
        const killSerialized = JSON.stringify(killLog.meta);
        assert.ok(killSerialized.includes('[REDACTED]'));
        assert.ok(killSerialized.includes('<USER_DIR>'));
        assert.ok(!killSerialized.includes(secret));
        assert.ok(!killSerialized.includes(encodedSecret));
        assert.ok(!killSerialized.includes('alice'));

        const failLog = warnings.find((w) => w.msg === 'Task execution failed');
        assert.ok(failLog && failLog.meta, `Expected Task execution failed warning for mode=${mode}`);
        const failSerialized = JSON.stringify(failLog.meta);
        assert.ok(failSerialized.includes('[REDACTED]'));
        assert.ok(failSerialized.includes('<USER_DIR>'));
        assert.ok(!failSerialized.includes(secret));
        assert.ok(!failSerialized.includes(encodedSecret));
        assert.ok(!failSerialized.includes('alice'));

        await t2Running.promise;
        await flushMicrotasks();
        nextChild.exitCode = 0;
        nextChild.emit('close', 0, null);
        const r2 = await t2Done.promise;
        assert.equal(r2.status, 'completed');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await runner.dispose();
      }
    }

    // (c) Cancel racing post-spawn wiring exception still kills live child(7200) once and settles 'cancelled'
    {
      const fs = await makeSeededFs();
      const killedPids: number[] = [];
      let taskId = '';

      const runner = new TaskRunnerService({
        fs,
        spawnFn: () => {
          void runner.cancel(taskId);
          return createThrowingStdoutChild(7200) as unknown as ChildProcess;
        },
        killTreeFn: async (pid) => {
          killedPids.push(pid);
        },
      });

      const terminalDeferred = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'cancelled' || ev.task.status === 'failed' || ev.task.status === 'completed') {
          terminalDeferred.resolve(ev.task);
        }
      });

      try {
        const task = runner.enqueue(
          makeRequest({
            env: {},
            resolveEnv: async () => ({ env: { SECRET: secret }, secretValues: [secret] }),
          })
        );
        taskId = task.taskId;
        const terminal = await terminalDeferred.promise;
        assert.deepEqual(killedPids, [7200]);
        assert.equal(terminal.status, 'cancelled');
      } finally {
        await runner.dispose();
      }
    }
  });

  it('spawns runtime: "node" with [entryReal, ...args], default/trimmed nodeExecutablePath, and scrubs env across win32/linux/darwin without mutating caller objects', async () => {
    const processEnvBefore = { ...process.env };

    const makeSeededNodeFs = async (): Promise<InMemoryAddonFileSystem> => {
      const fs = new InMemoryAddonFileSystem();
      await fs.mkdir('/addons/node-addon/dist', { recursive: true });
      await fs.mkdir('/addons/node-addon/bin', { recursive: true });
      await fs.writeFile('/addons/node-addon/dist/cli.mjs', 'console.log("ok");\n');
      await fs.writeFile('/addons/node-addon/bin/tool', 'bin');
      return fs;
    };

    // 1. Default nodeExecutablePath fallback -> process.execPath
    {
      const fs = await makeSeededNodeFs();
      const spawned: Array<{ command: string; args: readonly string[]; options: TaskSpawnOptions }> = [];
      const runner = new TaskRunnerService({
        fs,
        getBaseEnv: () => ({ SAFE_VAR: 'keep' }),
        spawnFn: (command, args, options) => {
          spawned.push({ command, args, options });
          const c = createMockChild(7300);
          queueMicrotask(() => {
            c.exitCode = 0;
            c.emit('close', 0, null);
          });
          return c as unknown as ChildProcess;
        },
      });
      const done = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
          done.resolve(ev.task);
        }
      });
      try {
        runner.enqueue(
          makeRequest({
            addonDir: '/addons/node-addon',
            entryPoint: 'dist/cli.mjs',
            runtime: 'node',
            args: ['--flag', 'val'],
          })
        );
        const terminal = await done.promise;
        assert.equal(terminal.status, 'completed');
        assert.equal(spawned.length, 1);
        assert.equal(spawned[0].command, process.execPath);
        assert.deepEqual(spawned[0].args, ['/addons/node-addon/dist/cli.mjs', '--flag', 'val']);
        assert.equal(spawned[0].options.shell, false);
      } finally {
        await runner.dispose();
      }
    }

    // 2. Trimmed nodeExecutablePath + env scrubbing across win32/linux/darwin for both 'node' and 'native'
    const baseEnvFixture = {
      Node_Options: '--require /evil.js',
      node_extra_ca_certs: '/evil.pem',
      electron_run_as_node: '1',
      SAFE_VAR: 'keep',
    };
    const baseEnvSnapshot = { ...baseEnvFixture };

    for (const targetPlatform of ['win32', 'linux', 'darwin'] as const) {
      for (const runtime of ['node', 'native'] as const) {
        const fs = await makeSeededNodeFs();
        const spawned: Array<{ command: string; args: readonly string[]; options: TaskSpawnOptions }> = [];
        const runner = new TaskRunnerService({
          fs,
          targetPlatform,
          nodeExecutablePath: '  /runtime/node  ',
          getBaseEnv: () => baseEnvFixture,
          spawnFn: (command, args, options) => {
            spawned.push({ command, args, options });
            const c = createMockChild(7310);
            queueMicrotask(() => {
              c.exitCode = 0;
              c.emit('close', 0, null);
            });
            return c as unknown as ChildProcess;
          },
        });
        const done = createDeferred<AddonTaskRecord>();
        runner.onTaskEvent((ev) => {
          if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
            done.resolve(ev.task);
          }
        });
        try {
          runner.enqueue(
            makeRequest({
              addonDir: '/addons/node-addon',
              entryPoint: runtime === 'node' ? 'dist/cli.mjs' : 'bin/tool',
              runtime,
              args: ['--ok'],
              env: undefined,
              resolveEnv: undefined,
            })
          );
          const terminal = await done.promise;
          assert.equal(terminal.status, 'completed');
          assert.equal(spawned.length, 1);
          if (runtime === 'node') {
            assert.equal(spawned[0].command, '/runtime/node');
            assert.deepEqual(spawned[0].args, ['/addons/node-addon/dist/cli.mjs', '--ok']);
          } else {
            assert.equal(spawned[0].command, '/addons/node-addon/bin/tool');
            assert.deepEqual(spawned[0].args, ['--ok']);
          }
          const spawnedEnv = spawned[0].options.env!;
          assert.ok(spawnedEnv);
          assert.equal(spawnedEnv.SAFE_VAR, 'keep');
          assert.deepEqual(
            Object.keys(spawnedEnv).filter(
              (k) => k.toUpperCase() === 'NODE_OPTIONS' || k.toUpperCase() === 'NODE_EXTRA_CA_CERTS'
            ),
            []
          );
          const electronKeys = Object.keys(spawnedEnv).filter(
            (k) => k.toUpperCase() === 'ELECTRON_RUN_AS_NODE'
          );
          if (runtime === 'node') {
            assert.deepEqual(electronKeys, ['ELECTRON_RUN_AS_NODE']);
            assert.equal(spawnedEnv.ELECTRON_RUN_AS_NODE, '1');
          } else {
            assert.deepEqual(electronKeys, []);
          }
        } finally {
          await runner.dispose();
        }
      }
    }

    assert.deepEqual(baseEnvFixture, baseEnvSnapshot);
    assert.deepEqual({ ...process.env }, processEnvBefore);
  });

  it('performs post-merge request.resolveEnv() adversarial scrubbing and case-insensitive shadowing cleanup without mutating caller fixtures', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/node-addon/dist', { recursive: true });
    await fs.mkdir('/addons/node-addon/bin', { recursive: true });
    await fs.writeFile('/addons/node-addon/dist/cli.mjs', 'console.log("ok");\n');
    await fs.writeFile('/addons/node-addon/bin/tool', 'bin');

    const requestEnvFixture: Record<string, string> = {
      api_key: 'stale',
      Node_Options: '--require /bad.js',
      electron_run_as_node: '1',
      KEEP_ME: 'yes',
    };
    const requestEnvSnapshot = { ...requestEnvFixture };
    const resolvedEnvFixture: Record<string, string> = {
      NODE_OPTIONS: '--evil',
      Node_Extra_Ca_Certs: '/evil.pem',
      electron_run_as_node: '0',
      API_KEY: 'sk-test-1234',
    };
    const resolvedEnvSnapshot = { ...resolvedEnvFixture };

    for (const runtime of ['node', 'native'] as const) {
      let capturedEnv: NodeJS.ProcessEnv | undefined;
      const runner = new TaskRunnerService({
        fs,
        nodeExecutablePath: '/runtime/node',
        spawnFn: (_cmd, _args, opts) => {
          capturedEnv = opts.env;
          const c = createMockChild(7320);
          queueMicrotask(() => {
            c.exitCode = 0;
            c.emit('close', 0, null);
          });
          return c as unknown as ChildProcess;
        },
      });
      const done = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
          done.resolve(ev.task);
        }
      });
      try {
        runner.enqueue(
          makeRequest({
            addonDir: '/addons/node-addon',
            entryPoint: runtime === 'node' ? 'dist/cli.mjs' : 'bin/tool',
            runtime,
            env: requestEnvFixture,
            resolveEnv: async () => ({
              env: resolvedEnvFixture,
              secretValues: ['sk-test-1234'],
            }),
          })
        );
        const terminal = await done.promise;
        assert.equal(terminal.status, 'completed');
        assert.ok(capturedEnv);
        assert.equal(capturedEnv.KEEP_ME, 'yes');
        assert.equal(capturedEnv.API_KEY, 'sk-test-1234');
        assert.equal('api_key' in capturedEnv, false);
        assert.deepEqual(
          Object.keys(capturedEnv).filter(
            (k) => k.toUpperCase() === 'NODE_OPTIONS' || k.toUpperCase() === 'NODE_EXTRA_CA_CERTS'
          ),
          []
        );
        const electronKeys = Object.keys(capturedEnv).filter(
          (k) => k.toUpperCase() === 'ELECTRON_RUN_AS_NODE'
        );
        if (runtime === 'node') {
          assert.deepEqual(electronKeys, ['ELECTRON_RUN_AS_NODE']);
          assert.equal(capturedEnv.ELECTRON_RUN_AS_NODE, '1');
        } else {
          assert.deepEqual(electronKeys, []);
        }
      } finally {
        await runner.dispose();
      }
    }

    assert.deepEqual(requestEnvFixture, requestEnvSnapshot);
    assert.deepEqual(resolvedEnvFixture, resolvedEnvSnapshot);
  });

  it('catches throwing getBaseEnv() inside spawn try/catch for plain Error and AddonError, logs redacted metadata, and advances FIFO queue', async () => {
    const FIXED_NOW = 1_700_000_000_123;
    const secret = 'sk-live+key/999';
    const encodedSecret = encodeURIComponent(secret);
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/node-addon/dist', { recursive: true });
    await fs.writeFile('/addons/node-addon/dist/cli.mjs', 'console.log("ok");\n');

    const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
    const spawned: Array<{ command: string; args: readonly string[] }> = [];
    let baseEnvCall = 0;

    const runner = new TaskRunnerService({
      fs,
      nowFn: () => FIXED_NOW,
      nodeExecutablePath: '/runtime/node',
      logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
      getBaseEnv: () => {
        baseEnvCall += 1;
        if (baseEnvCall === 1) {
          const inner = Object.assign(new Error(`inner env fail ${secret}`), { code: 'EACCES' });
          throw new Error(`base env read failed ${encodedSecret}`, { cause: inner });
        }
        throw new AddonError('TASK_INVALID_INPUT', `addon env invalid ${secret}`);
      },
      spawnFn: (command, args) => {
        spawned.push({ command, args });
        const c = createMockChild(7330);
        queueMicrotask(() => {
          c.exitCode = 0;
          c.emit('close', 0, null);
        });
        return c as unknown as ChildProcess;
      },
    });

    const terminals: AddonTaskRecord[] = [];
    const allDone = createDeferred<void>();
    runner.onTaskEvent((ev) => {
      if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
        terminals.push(ev.task);
        if (terminals.length === 3) {
          allDone.resolve();
        }
      }
    });

    try {
      const resolveEnv = async () => ({ env: { API_KEY: secret }, secretValues: [secret] });
      runner.enqueue(
        makeRequest({
          actionId: 'plain-throw',
          addonDir: '/addons/node-addon',
          entryPoint: 'dist/cli.mjs',
          runtime: 'node',
          env: undefined,
          resolveEnv,
        })
      );
      runner.enqueue(
        makeRequest({
          actionId: 'addon-throw',
          addonDir: '/addons/node-addon',
          entryPoint: 'dist/cli.mjs',
          runtime: 'node',
          env: undefined,
          resolveEnv,
        })
      );
      runner.enqueue(
        makeRequest({
          actionId: 'explicit-env-ok',
          addonDir: '/addons/node-addon',
          entryPoint: 'dist/cli.mjs',
          runtime: 'node',
          env: { SAFE_VAR: 'ok' },
        })
      );

      await allDone.promise;
      assert.equal(terminals[0].status, 'failed');
      if (terminals[0].status === 'failed') {
        assert.equal(terminals[0].errorCode, 'TASK_EXEC_BLOCKED');
      }
      assert.equal(terminals[1].status, 'failed');
      if (terminals[1].status === 'failed') {
        assert.equal(terminals[1].errorCode, 'TASK_INVALID_INPUT');
      }
      assert.equal(terminals[2].status, 'completed');
      assert.equal(spawned.length, 1);

      assert.equal(warnings.length, 2);
      const m0 = warnings[0].meta!;
      assert.equal(m0.runtime, 'node');
      assert.equal(m0.finishedAt, FIXED_NOW);
      assert.ok(Array.isArray(m0.causeChain));
      assert.ok((m0.causeChain as readonly string[]).some((c) => c.includes('[EACCES]')));
      const m0Json = JSON.stringify(m0);
      assert.ok(m0Json.includes('[REDACTED]'));
      assert.ok(!m0Json.includes(secret));
      assert.ok(!m0Json.includes(encodedSecret));

      const m1 = warnings[1].meta!;
      assert.equal(m1.runtime, 'node');
      assert.equal(m1.errorCode, 'TASK_INVALID_INPUT');
      assert.equal(m1.causeCode, undefined);
      assert.equal(m1.finishedAt, FIXED_NOW);
    } finally {
      await runner.dispose();
    }
  });

  it('rejects containment escape, unknown runtime, symlinks, directory entryPoint, omitted entryPoint with externalExecutable, bad nodeExecutablePath, and enforces externalExecutableSpec parity', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/node-addon/dist/cli.js', { recursive: true });
    await fs.mkdir('/addons/node-addon/bin', { recursive: true });
    await fs.mkdir('/outside', { recursive: true });
    await fs.mkdir('/tools', { recursive: true });
    await fs.writeFile('/addons/node-addon/dist/valid.mjs', 'console.log("ok");\n');
    await fs.writeFile('/addons/node-addon/bin/not-js.bin', 'binary');
    await fs.writeFile('/addons/node-addon/bin/evil.bat', '@echo off');
    await fs.writeFile('/outside/escape.mjs', 'console.log("escape");\n');
    await fs.writeFile('/tools/ext.exe', 'MZ');
    await fs.writeFile('/tools/bad.cmd', '@echo off');
    fs.addSymlink('/addons/node-addon/dist/escape.mjs', '/outside/escape.mjs');
    fs.addSymlink('/addons/node-addon/dist/entry.mjs', '/addons/node-addon/bin/not-js.bin');
    fs.addSymlink('/addons/node-addon/bin/sneaky-native', '/addons/node-addon/bin/evil.bat');

    const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
    let spawnCount = 0;

    const runOne = async (
      reqOverrides: Partial<TaskEnqueueRequest>,
      runnerOverrides: { nodeExecutablePath?: string } = {}
    ): Promise<AddonTaskRecord> => {
      const runner = new TaskRunnerService({
        fs,
        nodeExecutablePath: runnerOverrides.nodeExecutablePath ?? '/runtime/node',
        redactOutput: (line) => line.replace(/python/gi, '<SANITIZED_RT>'),
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => {
          spawnCount += 1;
          const c = createMockChild(7340 + spawnCount);
          queueMicrotask(() => {
            c.exitCode = 0;
            c.emit('close', 0, null);
          });
          return c as unknown as ChildProcess;
        },
      });
      const done = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
          done.resolve(ev.task);
        }
      });
      try {
        runner.enqueue(
          makeRequest({
            addonDir: '/addons/node-addon',
            entryPoint: 'dist/valid.mjs',
            runtime: 'node',
            env: {},
            ...reqOverrides,
          })
        );
        return await done.promise;
      } finally {
        await runner.dispose();
      }
    };

    // Containment escape -> PATH_CONTAINMENT_VIOLATION
    const escaped = await runOne({ entryPoint: 'dist/escape.mjs' });
    assert.equal(escaped.status, 'failed');
    if (escaped.status === 'failed') {
      assert.equal(escaped.errorCode, 'PATH_CONTAINMENT_VIOLATION');
    }

    // Unknown runtime -> TASK_EXEC_BLOCKED + sanitized meta.runtime
    warnings.length = 0;
    const badRuntime = await runOne({ runtime: 'python' as unknown as AddonTaskRuntime });
    assert.equal(badRuntime.status, 'failed');
    if (badRuntime.status === 'failed') {
      assert.equal(badRuntime.errorCode, 'TASK_EXEC_BLOCKED');
    }
    assert.equal(warnings[0]?.meta?.runtime, '<SANITIZED_RT>');

    // Intra-addonDir symlink to non-JS for 'node' -> TASK_EXEC_BLOCKED
    const nodeSymlink = await runOne({ entryPoint: 'dist/entry.mjs' });
    assert.equal(nodeSymlink.status, 'failed');
    if (nodeSymlink.status === 'failed') {
      assert.equal(nodeSymlink.errorCode, 'TASK_EXEC_BLOCKED');
    }

    // Intra-addonDir symlink to .bat for 'native' -> TASK_EXEC_BLOCKED
    const nativeSymlink = await runOne({ runtime: 'native', entryPoint: 'bin/sneaky-native' });
    assert.equal(nativeSymlink.status, 'failed');
    if (nativeSymlink.status === 'failed') {
      assert.equal(nativeSymlink.errorCode, 'TASK_EXEC_BLOCKED');
    }

    // Directory named dist/cli.js -> TASK_EXEC_BLOCKED
    const dirEntry = await runOne({ entryPoint: 'dist/cli.js' });
    assert.equal(dirEntry.status, 'failed');
    if (dirEntry.status === 'failed') {
      assert.equal(dirEntry.errorCode, 'TASK_EXEC_BLOCKED');
    }

    // runtime: 'node' with entryPoint: undefined alongside valid externalExecutablePath -> TASK_EXEC_BLOCKED
    const omittedEntry = await runOne({
      entryPoint: undefined,
      externalExecutablePath: '/tools/ext.exe',
    });
    assert.equal(omittedEntry.status, 'failed');
    if (omittedEntry.status === 'failed') {
      assert.equal(omittedEntry.errorCode, 'TASK_EXEC_BLOCKED');
    }

    // Empty/whitespace/NUL nodeExecutablePath -> TASK_EXEC_BLOCKED
    for (const badNodePath of ['', '   ', '/runtime/node\0bad']) {
      const r = await runOne({}, { nodeExecutablePath: badNodePath });
      assert.equal(r.status, 'failed');
      if (r.status === 'failed') {
        assert.equal(r.errorCode, 'TASK_EXEC_BLOCKED');
      }
    }

    // NUL/non-string/non-JS entryPoint -> TASK_EXEC_BLOCKED
    for (const badEntry of ['dist/cli\0.mjs', 123 as unknown as string, 'bin/not-js.bin']) {
      const r = await runOne({ entryPoint: badEntry });
      assert.equal(r.status, 'failed');
      if (r.status === 'failed') {
        assert.equal(r.errorCode, 'TASK_EXEC_BLOCKED');
      }
    }

    // externalExecutableSpec parity on runtime: 'node'
    const missingExt = await runOne({
      externalExecutableSpec: { label: 'Ext', required: true },
      externalExecutablePath: undefined,
    });
    assert.equal(missingExt.status, 'failed');
    if (missingExt.status === 'failed') {
      assert.equal(missingExt.errorCode, 'EXTERNAL_EXECUTABLE_MISSING');
    }

    const invalidExt = await runOne({
      externalExecutableSpec: { label: 'Ext', required: true, allowedFileNames: ['ext.exe'] },
      externalExecutablePath: '/tools/bad.cmd',
    });
    assert.equal(invalidExt.status, 'failed');
    if (invalidExt.status === 'failed') {
      assert.equal(invalidExt.errorCode, 'EXTERNAL_EXECUTABLE_INVALID');
    }

    assert.equal(spawnCount, 0);

    // Valid externalExecutablePath on runtime: 'node' succeeds
    const validExt = await runOne({
      externalExecutableSpec: { label: 'Ext', required: true, allowedFileNames: ['ext.exe'] },
      externalExecutablePath: '/tools/ext.exe',
    });
    assert.equal(validExt.status, 'completed');
    assert.equal(spawnCount, 1);
  });

  it('handles fs.stat(entryReal) EACCES errors and disambiguated post-realpath vs pending-stat cancel/dispose races', async () => {
    const FIXED_NOW = 1_700_000_000_123;
    const redactUser = (line: string) => line.replace(/C:\\Users\\alice/gi, '<USER_DIR>');

    const makeSeededNodeFs = async (): Promise<InMemoryAddonFileSystem> => {
      const fs = new InMemoryAddonFileSystem();
      await fs.mkdir('/addons/node-addon/dist', { recursive: true });
      await fs.writeFile('/addons/node-addon/dist/cli.mjs', 'console.log("ok");\n');
      return fs;
    };

    const makeNodeRequest = (overrides: Partial<TaskEnqueueRequest> = {}) =>
      makeRequest({
        addonDir: '/addons/node-addon',
        entryPoint: 'dist/cli.mjs',
        runtime: 'node',
        env: {},
        ...overrides,
      });

    // 1. fs.stat(entryReal) non-cancel EACCES error -> TASK_EXEC_BLOCKED, FIFO advances, full logger metadata
    {
      const fs = await makeSeededNodeFs();
      let statCalls = 0;
      const origStat = fs.stat.bind(fs);
      fs.stat = async (p: string) => {
        statCalls += 1;
        if (statCalls === 1) {
          throw Object.assign(
            new Error('EACCES: permission denied, stat C:\\Users\\alice\\addons\\cli.mjs'),
            { code: 'EACCES' }
          );
        }
        return origStat(p);
      };

      const warnings: Array<{ msg: string; meta?: Readonly<Record<string, unknown>> }> = [];
      let spawnCount = 0;
      const runner = new TaskRunnerService({
        fs,
        nowFn: () => FIXED_NOW,
        nodeExecutablePath: '/runtime/node',
        redactOutput: redactUser,
        logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
        spawnFn: () => {
          spawnCount += 1;
          const c = createMockChild(7350);
          queueMicrotask(() => {
            c.exitCode = 0;
            c.emit('close', 0, null);
          });
          return c as unknown as ChildProcess;
        },
      });

      const terminals: AddonTaskRecord[] = [];
      const allDone = createDeferred<void>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
          terminals.push(ev.task);
          if (terminals.length === 2) {
            allDone.resolve();
          }
        }
      });

      try {
        const t1 = runner.enqueue(makeNodeRequest({ actionId: 'stat-fail' }));
        runner.enqueue(makeNodeRequest({ actionId: 'stat-ok' }));
        await allDone.promise;

        assert.equal(terminals[0].status, 'failed');
        if (terminals[0].status === 'failed') {
          assert.equal(terminals[0].errorCode, 'TASK_EXEC_BLOCKED');
        }
        assert.equal(terminals[1].status, 'completed');
        assert.equal(spawnCount, 1);

        const failLog = warnings.find((w) => w.msg === 'Task execution failed');
        assert.ok(failLog && failLog.meta);
        assert.equal(failLog.meta.operation, 'task.run');
        assert.equal(failLog.meta.taskId, t1.taskId);
        assert.equal(failLog.meta.addonId, 'rpgm-pre-translator');
        assert.equal(failLog.meta.actionId, 'stat-fail');
        assert.equal(failLog.meta.gameKey, 'f95:100');
        assert.equal(failLog.meta.runtime, 'node');
        assert.equal(failLog.meta.errorCode, 'TASK_EXEC_BLOCKED');
        assert.equal(failLog.meta.causeCode, 'EACCES');
        assert.equal(failLog.meta.finishedAt, FIXED_NOW);
        assert.equal(typeof failLog.meta.stack, 'string');
        assert.ok(String(failLog.meta.error).includes('<USER_DIR>'));
        assert.ok(!JSON.stringify(failLog.meta).includes('alice'));
      } finally {
        await runner.dispose();
      }
    }

    // 2. Disambiguated post-realpath short-circuit before isStrictlyContained and fs.stat
    {
      const fsRealpathRace = await makeSeededNodeFs();
      const secondRealpathEntered = createDeferred<void>();
      const realpathGate = createDeferred<string>();
      const origRealpath = fsRealpathRace.realpath.bind(fsRealpathRace);
      let realpathCalls = 0;
      let statCalls = 0;
      fsRealpathRace.realpath = async (p: string) => {
        realpathCalls += 1;
        if (realpathCalls === 2) {
          secondRealpathEntered.resolve();
          return realpathGate.promise;
        }
        return origRealpath(p);
      };
      fsRealpathRace.stat = async (p: string) => {
        statCalls += 1;
        return InMemoryAddonFileSystem.prototype.stat.call(fsRealpathRace, p);
      };

      let spawnCount = 0;
      const runner = new TaskRunnerService({
        fs: fsRealpathRace,
        nodeExecutablePath: '/runtime/node',
        spawnFn: () => {
          spawnCount += 1;
          return createMockChild() as unknown as ChildProcess;
        },
      });
      const done = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
          done.resolve(ev.task);
        }
      });

      try {
        const task = runner.enqueue(makeNodeRequest());
        await secondRealpathEntered.promise;
        await runner.cancel(task.taskId);
        realpathGate.resolve('/outside/escape.bin');
        const terminal = await done.promise;

        assert.equal(realpathCalls, 2);
        assert.equal(statCalls, 0);
        assert.equal(spawnCount, 0);
        assert.equal(terminal.status, 'cancelled');
      } finally {
        await runner.dispose();
      }
    }

    // 3. Pending fs.stat(entryReal) cancel/dispose races (resolve-to-directory and reject EACCES)
    for (const mode of ['resolve-dir', 'reject-eacces'] as const) {
      const fsStatRace = await makeSeededNodeFs();
      const statEntered = createDeferred<void>();
      const statGate = createDeferred<AddonFileStat>();
      let statCallsB = 0;
      fsStatRace.stat = async () => {
        statCallsB += 1;
        statEntered.resolve();
        return statGate.promise;
      };

      let spawnCount = 0;
      const runner = new TaskRunnerService({
        fs: fsStatRace,
        nodeExecutablePath: '/runtime/node',
        spawnFn: () => {
          spawnCount += 1;
          return createMockChild() as unknown as ChildProcess;
        },
      });
      const done = createDeferred<AddonTaskRecord>();
      runner.onTaskEvent((ev) => {
        if (ev.task.status === 'completed' || ev.task.status === 'failed' || ev.task.status === 'cancelled') {
          done.resolve(ev.task);
        }
      });

      try {
        const task = runner.enqueue(makeNodeRequest());
        await statEntered.promise;
        if (mode === 'resolve-dir') {
          await runner.cancel(task.taskId);
          statGate.resolve({
            size: 0,
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
          });
        } else {
          await runner.dispose();
          statGate.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
        }
        const terminal = await done.promise;
        assert.equal(statCallsB, 1);
        assert.equal(spawnCount, 0);
        assert.equal(terminal.status, 'cancelled');
      } finally {
        await runner.dispose();
      }
    }
  });

  it('executes a real .mjs subprocess with env scrubbing, shell:false argv preservation, json-stream progress, and live cancellation', { timeout: 15_000 }, async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'yumeshelf-node-task-'));
    const scriptDir = path.join(tmpDir, 'dist');
    await fsPromises.mkdir(scriptDir, { recursive: true });
    const scriptPath = path.join(scriptDir, 'cli.mjs');

    const expectedArgs = ['--flag', 'value with spaces', '--expr', 'a&b|c'];
    const scriptSource = `
const args = process.argv.slice(2);
if (args[0] === '--hold') {
  process.stdout.write('{"percent": 15, "step": "ready-for-cancel"}\\n');
  setInterval(() => {}, 1000);
} else {
  const expected = ${JSON.stringify(expectedArgs)};
  const envOk =
    process.env.ELECTRON_RUN_AS_NODE === '1' &&
    process.env.NODE_OPTIONS === undefined &&
    process.env.NODE_EXTRA_CA_CERTS === undefined;
  const argvOk =
    args.length === expected.length &&
    args.every((v, i) => v === expected[i]);
  if (!envOk || !argvOk) {
    process.stderr.write('mismatch: ' + JSON.stringify({ envOk, argvOk, args }) + '\\n');
    process.exitCode = 2;
  } else {
    process.stdout.write('{"percent": 50, "step": "extracting"}\\n');
  }
}
`;
    await fsPromises.writeFile(scriptPath, scriptSource, 'utf8');

    const runner = new TaskRunnerService({
      fs: new NodeAddonFileSystem(),
      nodeExecutablePath: process.execPath,
      gracefulShutdownTimeoutMs: 500,
      getBaseEnv: () => ({
        ...process.env,
        NODE_OPTIONS: '--require /nonexistent-should-be-scrubbed.js',
        NODE_EXTRA_CA_CERTS: '/nonexistent-ca.pem',
      }),
    });

    try {
      // Leg 1: Completion with env scrubbing, argv preservation, and json-stream progress
      {
        const terminalDeferred = createDeferred<AddonTaskRecord>();
        let observedProgress = false;
        const unsubscribe = runner.onTaskEvent((ev) => {
          if (ev.task.actionId !== 'real-complete') return;
          if (
            ev.task.status === 'running' &&
            ev.task.percent === 50 &&
            ev.task.step === 'extracting'
          ) {
            observedProgress = true;
          }
          if (
            ev.task.status === 'completed' ||
            ev.task.status === 'failed' ||
            ev.task.status === 'cancelled'
          ) {
            terminalDeferred.resolve(ev.task);
          }
        });
        try {
          runner.enqueue(
            makeRequest({
              actionId: 'real-complete',
              addonDir: tmpDir,
              entryPoint: 'dist/cli.mjs',
              runtime: 'node',
              args: expectedArgs,
              progressFormat: 'json-stream',
            })
          );
          const terminal = await terminalDeferred.promise;
          assert.equal(terminal.status, 'completed');
          assert.equal(observedProgress, true);
        } finally {
          unsubscribe();
        }
      }

      // Leg 2: Mid-flight cancellation wired in a single pre-enqueue subscription
      {
        const readyDeferred = createDeferred<void>();
        const terminalDeferred = createDeferred<AddonTaskRecord>();
        let readySettled = false;
        const unsubscribe = runner.onTaskEvent((ev) => {
          if (ev.task.actionId !== 'hold-cancel') return;
          if (
            !readySettled &&
            ev.task.status === 'running' &&
            ev.task.percent === 15 &&
            ev.task.step === 'ready-for-cancel'
          ) {
            readySettled = true;
            readyDeferred.resolve();
          }
          if (
            ev.task.status === 'completed' ||
            ev.task.status === 'failed' ||
            ev.task.status === 'cancelled'
          ) {
            terminalDeferred.resolve(ev.task);
            if (!readySettled) {
              readySettled = true;
              readyDeferred.reject(
                new Error(`Subprocess terminated before ready-for-cancel: ${ev.task.status}`)
              );
            }
          }
        });
        try {
          const task = runner.enqueue(
            makeRequest({
              actionId: 'hold-cancel',
              addonDir: tmpDir,
              entryPoint: 'dist/cli.mjs',
              runtime: 'node',
              args: ['--hold'],
              progressFormat: 'json-stream',
            })
          );
          await readyDeferred.promise;
          const cancelled = await runner.cancel(task.taskId);
          const terminal = await terminalDeferred.promise;
          assert.equal(cancelled, true);
          assert.equal(terminal.status, 'cancelled');
          assert.equal(runner.listTasks().active, null);
        } finally {
          unsubscribe();
        }
      }
    } finally {
      await runner.dispose();
      await fsPromises.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
