import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  CompanionSupervisor,
  DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  InMemoryAddonFileSystem,
  isAddonError,
  type AddonLogger,
  type CompanionSpawnOptions,
} from '../dist/index.js';

class FakeChildProcess extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: string[] = [];

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(String(signal ?? 'SIGTERM'));
    return true;
  }
}

describe('CompanionSupervisor', () => {
  it('validates timeout bounds, blocks .bat/.cmd, and enforces realpath containment without calling spawnFn', async () => {
    assert.throws(() => new CompanionSupervisor({ gracefulShutdownTimeoutMs: 0 }), RangeError);
    assert.equal(DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS, 5_000);

    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/c', { recursive: true });
    await fs.mkdir('/outside', { recursive: true });
    await fs.writeFile('/outside/evil.exe', 'x');
    fs.addSymlink('/addons/c/link.exe', '/outside/evil.exe');

    let spawnCalled = false;
    const supervisor = new CompanionSupervisor({
      fs,
      spawnFn: () => {
        spawnCalled = true;
        return new FakeChildProcess(1) as unknown as ChildProcess;
      },
    });

    await assert.rejects(
      () =>
        supervisor.launch('game-1', {
          addonId: 'comp-a',
          addonDir: '/addons/c',
          entryPoint: 'run.bat',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'COMPANION_EXEC_BLOCKED'
    );

    await assert.rejects(
      () =>
        supervisor.launch('game-1', {
          addonId: 'comp-a',
          addonDir: '/addons/c',
          entryPoint: 'link.exe',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );

    assert.equal(spawnCalled, false);
  });

  it('spawns with hardened options, deregisters exited children, and aborts launch if dispose() races with realpath()', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/c', { recursive: true });
    await fs.writeFile('/addons/c/helper.exe', 'bin');

    let capturedOpts: CompanionSpawnOptions | undefined;
    const killedPids: number[] = [];
    const fakeChild = new FakeChildProcess(42);

    const supervisor = new CompanionSupervisor({
      fs,
      spawnFn: (_cmd, _args, opts) => {
        capturedOpts = opts;
        return fakeChild as unknown as ChildProcess;
      },
      killTreeFn: (pid) => {
        killedPids.push(pid);
      },
    });

    await supervisor.launch('game-1', {
      addonId: 'comp-a',
      addonDir: '/addons/c',
      entryPoint: 'helper.exe',
    });
    assert.deepEqual(
      { shell: capturedOpts?.shell, windowsHide: capturedOpts?.windowsHide, stdio: capturedOpts?.stdio },
      { shell: false, windowsHide: true, stdio: 'ignore' }
    );

    // Child exits cleanly -> deregistered, stop() never calls killTreeFn
    fakeChild.exitCode = 0;
    fakeChild.emit('exit', 0, null);
    await supervisor.stop('game-1');
    assert.deepEqual(killedPids, []);

    // dispose() called while realpath() is in flight prevents spawnFn invocation
    let spawnCount = 0;
    let resolveRealpath!: () => void;
    let pausedOnce = false;
    const origRealpath = fs.realpath.bind(fs);
    fs.realpath = async (p) => {
      if (!pausedOnce) {
        pausedOnce = true;
        await new Promise<void>((r) => {
          resolveRealpath = r;
        });
      }
      return origRealpath(p);
    };

    const racingSupervisor = new CompanionSupervisor({
      fs,
      spawnFn: () => {
        spawnCount++;
        return new FakeChildProcess(99) as unknown as ChildProcess;
      },
    });

    const launchPromise = racingSupervisor.launch('game-2', {
      addonId: 'comp-b',
      addonDir: '/addons/c',
      entryPoint: 'helper.exe',
    });
    await new Promise<void>((r) => setImmediate(r));
    const disposeP1 = racingSupervisor.dispose();
    const disposeP2 = racingSupervisor[Symbol.asyncDispose]();
    resolveRealpath();
    const launched = await launchPromise;
    await Promise.all([disposeP1, disposeP2]);
    assert.equal(launched, null);
    assert.equal(spawnCount, 0);
  });

  it('escalates to killTreeFn at gracefulShutdownTimeoutMs via fake timers and clears timer on clean exit', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/c', { recursive: true });
    await fs.writeFile('/addons/c/helper.exe', 'bin');

    const warnings: string[] = [];
    const logger: AddonLogger = { warn: (msg) => warnings.push(msg) };
    const killedPids: number[] = [];
    const stubChild = new FakeChildProcess(101);

    const supervisor = new CompanionSupervisor({
      fs,
      gracefulShutdownTimeoutMs: 500,
      spawnFn: () => stubChild as unknown as ChildProcess,
      killTreeFn: (pid) => {
        killedPids.push(pid);
      },
      logger,
    });

    await supervisor.launch('game-stuck', {
      addonId: 'stuck',
      addonDir: '/addons/c',
      entryPoint: 'helper.exe',
    });

    const stopPromise = supervisor.stop('game-stuck');
    await new Promise<void>((r) => setImmediate(r));
    t.mock.timers.tick(499);
    assert.equal(killedPids.length, 0);
    t.mock.timers.tick(1);
    await stopPromise;
    assert.deepEqual(killedPids, [101]);
    assert.equal(warnings.length, 1);

    // Clean exit immediately clears timer -> tick(1000) never calls killTreeFn
    const cleanChild = new FakeChildProcess(202);
    const cleanSupervisor = new CompanionSupervisor({
      fs,
      gracefulShutdownTimeoutMs: 500,
      spawnFn: () => cleanChild as unknown as ChildProcess,
      killTreeFn: (pid) => {
        killedPids.push(pid);
      },
    });
    await cleanSupervisor.launch('game-clean', {
      addonId: 'clean',
      addonDir: '/addons/c',
      entryPoint: 'helper.exe',
    });
    const cleanStop = cleanSupervisor.stop('game-clean');
    cleanChild.exitCode = 0;
    cleanChild.emit('exit', 0, null);
    await cleanStop;
    t.mock.timers.tick(1000);
    assert.deepEqual(killedPids, [101]);
  });

  it('resolves Windows drive-letter addonDir without cwd corruption and still blocks escapes', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('C:/Users/Alice/AppData/Roaming/YumeShelf/addons/background-win32', { recursive: true });
    await fs.writeFile(
      'C:/Users/Alice/AppData/Roaming/YumeShelf/addons/background-win32/background-win32-launcher.exe',
      'exe'
    );
    await fs.mkdir('C:/Users/Alice/AppData/Roaming/YumeShelf/addons/other', { recursive: true });
    await fs.writeFile('C:/Users/Alice/AppData/Roaming/YumeShelf/addons/other/evil.exe', 'exe');

    const spawned: string[] = [];
    const child = new FakeChildProcess(303);
    const supervisor = new CompanionSupervisor({
      fs,
      spawnFn: (cmd) => {
        spawned.push(cmd);
        return child as unknown as ChildProcess;
      },
    });

    await supervisor.launch('game-win32', {
      addonId: 'background-win32',
      addonDir: 'C:\\Users\\Alice\\AppData\\Roaming\\YumeShelf\\addons\\background-win32',
      entryPoint: 'background-win32-launcher.exe',
    });
    assert.deepEqual(spawned, [
      'C:/Users/Alice/AppData/Roaming/YumeShelf/addons/background-win32/background-win32-launcher.exe',
    ]);
    child.exitCode = 0;
    child.emit('exit', 0, null);

    await assert.rejects(
      () =>
        supervisor.launch('game-win32-escape', {
          addonId: 'background-win32',
          addonDir: 'C:\\Users\\Alice\\AppData\\Roaming\\YumeShelf\\addons\\background-win32',
          entryPoint: '../other/evil.exe',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'PATH_CONTAINMENT_VIOLATION'
    );
    await supervisor.dispose();
  });

  it('supports direct-launch and wrapper dual execution modes for externalExecutable with strict validation', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons/wrap', { recursive: true });
    await fs.writeFile('/addons/wrap/wrapper.exe', 'wrap');
    await fs.mkdir('/external/luna', { recursive: true });
    await fs.writeFile('/external/luna/LunaTranslator.exe', 'exe');
    await fs.writeFile('/external/luna/evil.bat', '@echo off');
    fs.addSymlink('/external/luna/link.exe', '/external/luna/evil.bat');

    const calls: Array<{ cmd: string; args: readonly string[]; shell: boolean; cwd?: string }> = [];
    const spawnedChildren: FakeChildProcess[] = [];
    const supervisor = new CompanionSupervisor({
      fs,
      gracefulShutdownTimeoutMs: 10,
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, shell: opts.shell, cwd: opts.cwd });
        const child = new FakeChildProcess(400 + calls.length);
        spawnedChildren.push(child);
        return child as unknown as ChildProcess;
      },
      killTreeFn: () => {},
    });

    // Direct launch mode: entryPoint omitted, spawns externalExeReal with shell: false and cwd = dirname(exe)
    await supervisor.launch('game-direct', {
      addonId: 'luna',
      addonDir: '/addons/luna',
      externalExecutablePath: '/external/luna/LunaTranslator.exe',
      externalExecutableSpec: { label: 'Luna', allowedFileNames: ['lunatranslator.exe'] },
      args: ['--attach'],
    });
    assert.deepEqual(calls[0], {
      cmd: '/external/luna/LunaTranslator.exe',
      args: ['--attach'],
      shell: false,
      cwd: '/external/luna',
    });

    // Direct launch rejects missing path, .bat symlink, directory, and disallowed basename
    await assert.rejects(
      () => supervisor.launch('g1', { addonId: 'luna', addonDir: '/addons/luna' }),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_MISSING'
    );
    await assert.rejects(
      () =>
        supervisor.launch('g2', {
          addonId: 'luna',
          addonDir: '/addons/luna',
          externalExecutablePath: '/external/luna/link.exe',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );
    await assert.rejects(
      () =>
        supervisor.launch('g3', {
          addonId: 'luna',
          addonDir: '/addons/luna',
          externalExecutablePath: '/external/luna',
        }),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );
    await assert.rejects(
      () =>
        supervisor.launch('g4', {
          addonId: 'luna',
          addonDir: '/addons/luna',
          externalExecutablePath: '/external/luna/LunaTranslator.exe',
          externalExecutableSpec: { label: 'Other', allowedFileNames: ['other.exe'] },
        }),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_INVALID'
    );

    // Wrapper mode: enforces required externalExecutableSpec, validates path, and keeps entryPoint containment
    await assert.rejects(
      () =>
        supervisor.launch('g5', {
          addonId: 'wrap',
          addonDir: '/addons/wrap',
          entryPoint: 'wrapper.exe',
          externalExecutableSpec: { label: 'Luna', required: true },
        }),
      (err: unknown) => isAddonError(err) && err.code === 'EXTERNAL_EXECUTABLE_MISSING'
    );

    await supervisor.launch('g6', {
      addonId: 'wrap',
      addonDir: '/addons/wrap',
      entryPoint: 'wrapper.exe',
      externalExecutablePath: '/external/luna/LunaTranslator.exe',
      externalExecutableSpec: { label: 'Luna', allowedFileNames: ['LunaTranslator.exe'] },
    });
    assert.deepEqual(calls[1], {
      cmd: '/addons/wrap/wrapper.exe',
      args: [],
      shell: false,
      cwd: '/addons/wrap',
    });

    await supervisor.dispose();
  });
});
