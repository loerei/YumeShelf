import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  AddonError,
  InMemoryAddonFileSystem,
  MAX_TASK_ERROR_CHARS,
  MAX_TASK_STEP_CHARS,
  TaskRunnerService,
  isAddonError,
  type AddonTaskEvent,
  type AddonTaskListSnapshot,
  type AddonTaskRecord,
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
});
