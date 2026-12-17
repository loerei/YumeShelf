/// <reference types="node" />
import { EventEmitter, getEventListeners } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleIconExtractMessage,
  type IconWorkerResponseMeta,
} from './icon-extractor-worker';
import { createWorkerPool, resolveIconWorkerScriptPath } from './worker-pool';

class FakeChildProcess extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  readonly send = vi.fn((_msg: unknown) => true);
  readonly kill = vi.fn((signal?: NodeJS.Signals | number) => {
    if (this.emitExitOnKill) {
      this.exitCode = 0;
      this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      this.emit('exit', this.exitCode, this.signalCode);
    }
    return true;
  });

  private readonly emitExitOnKill: boolean;

  constructor(options: { pid?: number; emitExitOnKill?: boolean } = {}) {
    super();
    this.pid = options.pid ?? 2000;
    this.emitExitOnKill = options.emitExitOnKill ?? true;
  }
}

function asChildProcess(fake: FakeChildProcess): ChildProcess {
  return fake as unknown as ChildProcess;
}

function createResponsiveWorker(
  pid: number,
  base64Output: string,
  options: { emitExitOnKill?: boolean } = {}
): FakeChildProcess {
  const worker = new FakeChildProcess({ pid, emitExitOnKill: options.emitExitOnKill ?? true });
  worker.send.mockImplementation((rawMsg: unknown) => {
    const msg = rawMsg as { id: number };
    queueMicrotask(() => {
      worker.emit('message', {
        id: msg.id,
        base64: base64Output,
        meta: { pid, rawLength: base64Output.length, durationMs: 5 },
      });
    });
    return true;
  });
  queueMicrotask(() => {
    worker.emit('message', { type: 'ready' });
  });
  return worker;
}

describe('icon-extractor-worker & worker-pool', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('resolveIconWorkerScriptPath & packaging closure', () => {
    it.each([
      {
        targetPlatform: 'win32' as const,
        devRoot: 'D:\\Projects\\YumeShelf\\dist',
        expectedDev: 'D:\\Projects\\YumeShelf\\dist\\main\\icon-pipeline\\icon-extractor-worker.js',
        asarRoot: 'C:\\Program Files\\YumeShelf\\resources\\app.asar\\dist',
        expectedUnpacked:
          'C:\\Program Files\\YumeShelf\\resources\\app.asar.unpacked\\dist\\main\\icon-pipeline\\icon-extractor-worker.js',
      },
      {
        targetPlatform: 'linux' as const,
        devRoot: '/repo/dist',
        expectedDev: '/repo/dist/main/icon-pipeline/icon-extractor-worker.js',
        asarRoot: '/opt/YumeShelf/resources/app.asar/dist',
        expectedUnpacked:
          '/opt/YumeShelf/resources/app.asar.unpacked/dist/main/icon-pipeline/icon-extractor-worker.js',
      },
      {
        targetPlatform: 'darwin' as const,
        devRoot: '/Users/dev/YumeShelf/dist',
        expectedDev: '/Users/dev/YumeShelf/dist/main/icon-pipeline/icon-extractor-worker.js',
        asarRoot: '/Applications/YumeShelf.app/Contents/Resources/app.asar/dist',
        expectedUnpacked:
          '/Applications/YumeShelf.app/Contents/Resources/app.asar.unpacked/dist/main/icon-pipeline/icon-extractor-worker.js',
      },
    ])(
      'resolves dev, packaged app.asar -> app.asar.unpacked, and idempotent unpacked paths on $targetPlatform',
      ({ targetPlatform, devRoot, expectedDev, asarRoot, expectedUnpacked }) => {
        const devResolved = resolveIconWorkerScriptPath(
          devRoot,
          (p) => p === expectedDev,
          targetPlatform
        );
        expect(devResolved).toBe(expectedDev);
        expect(devResolved).not.toContain('icon-extractor.js');

        const packagedResolved = resolveIconWorkerScriptPath(
          asarRoot,
          (p) => p === expectedUnpacked,
          targetPlatform
        );
        expect(packagedResolved).toBe(expectedUnpacked);
        expect(packagedResolved).not.toContain('.unpacked.unpacked');

        // Idempotent when sourceRootDir is already inside app.asar.unpacked
        const alreadyUnpackedRoot = asarRoot.replace('app.asar', 'app.asar.unpacked');
        const idempotentResolved = resolveIconWorkerScriptPath(
          alreadyUnpackedRoot,
          (p) => p === expectedUnpacked,
          targetPlatform
        );
        expect(idempotentResolved).toBe(expectedUnpacked);
        expect(idempotentResolved).not.toContain('.unpacked.unpacked');
      }
    );

    it('ensures package.json build.asarUnpack covers icon-extractor-worker.js and all its runtime local requires', () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..');
      const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
        build: { asarUnpack: string[] };
      };
      const workerSourcePath = path.join(__dirname, 'icon-extractor-worker.ts');
      const workerSource = fs.readFileSync(workerSourcePath, 'utf8');

      // Hermetic in-memory CJS transpilation via esbuild (no pre-built dist/ required)
      const transformed = esbuild.transformSync(workerSource, {
        loader: 'ts',
        format: 'cjs',
        target: 'node22',
      });

      const localRequires = [...transformed.code.matchAll(/require\((['"])(\.[^'"]+)\1\)/g)].map(
        (m) => m[2]
      );
      expect(localRequires).toContain('../../shared/path-sanitizer');

      const unpacked = new Set(pkg.build.asarUnpack);
      expect(unpacked.has('dist/main/icon-pipeline/icon-extractor-worker.js')).toBe(true);
      for (const reqSpec of localRequires) {
        const resolvedRel = path.posix
          .normalize(path.posix.join('dist/main/icon-pipeline', `${reqSpec}.js`))
          .replace(/^\.\//, '');
        expect(unpacked.has(resolvedRel), `Missing ${resolvedRel} in build.asarUnpack`).toBe(true);
      }
    });
  });

  describe('handleIconExtractMessage', () => {
    it('normalizes path once, handles id: 0 and deterministic monotonic durationMs, and never calls console.log', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const expectedBuf = Buffer.from('PNG_ICON_BYTES');
      const extractorFn = vi.fn(() => expectedBuf);
      const loadExtractor = vi.fn(() => extractorFn);
      const sent: Array<{ id: string | number; base64: string; meta: IconWorkerResponseMeta }> = [];

      const times = [100, 125];
      handleIconExtractMessage(
        {
          type: 'extract',
          id: 0,
          path: 'C:/Users/alice/Games/../Games//Game.exe',
          extPath: '/fake/extract-file-icon',
        },
        {
          loadExtractor,
          send: (p) => sent.push(p),
          now: () => times.shift() ?? 125,
          pid: 4242,
        }
      );

      expect(loadExtractor).toHaveBeenCalledTimes(1);
      expect(extractorFn).toHaveBeenCalledTimes(1);
      const expectedPath =
        process.platform === 'win32'
          ? 'C:\\Users\\alice\\Games\\Game.exe'
          : 'C:/Users/alice/Games/Game.exe';
      expect(extractorFn).toHaveBeenCalledWith(expectedPath, 256);
      expect(sent).toEqual([
        {
          id: 0,
          base64: expectedBuf.toString('base64'),
          meta: { pid: 4242, rawLength: expectedBuf.length, durationMs: 25 },
        },
      ]);
      expect(logSpy).not.toHaveBeenCalled();

      // Backwards clock clamps durationMs to 0
      const sentBackwards: Array<{
        id: string | number;
        base64: string;
        meta: IconWorkerResponseMeta;
      }> = [];
      const backwardsTimes = [100, 80];
      handleIconExtractMessage(
        {
          type: 'extract',
          id: 1,
          path: 'C:/Users/alice/Games/Game.exe',
          extPath: '/fake/extract-file-icon',
        },
        {
          loadExtractor: () => () => expectedBuf,
          send: (p) => sentBackwards.push(p),
          now: () => backwardsTimes.shift() ?? 80,
          pid: 4242,
        }
      );
      expect(sentBackwards[0].meta.durationMs).toBe(0);
    });

    it('emits empty base64 with rawLength 0 on empty buffer return', () => {
      const sent: Array<{ id: string | number; base64: string; meta: IconWorkerResponseMeta }> = [];
      handleIconExtractMessage(
        { type: 'extract', id: 2, path: '/games/empty.exe', extPath: '/fake/ext' },
        {
          loadExtractor: () => () => Buffer.alloc(0),
          send: (p) => sent.push(p),
          now: () => 50,
          pid: 101,
        }
      );
      expect(sent).toEqual([{ id: 2, base64: '', meta: { pid: 101, rawLength: 0, durationMs: 0 } }]);
    });

    it('sanitizes nested-cause extractor errors and invalid messages without leaking usernames', () => {
      const sent: Array<{ id: string | number; base64: string; meta: IconWorkerResponseMeta }> = [];
      const logger = { warn: vi.fn(), error: vi.fn() };

      handleIconExtractMessage(
        { type: 'extract', id: 3, path: 'C:\\Users\\alice\\Games\\Secret.exe', extPath: '/fake/ext' },
        {
          loadExtractor: () => () => {
            throw new Error('Outer failure C:\\Users\\alice\\Games\\Secret.exe', {
              cause: new Error('Inner failure /home/alice/Games/Secret.exe'),
            });
          },
          send: (p) => sent.push(p),
          now: () => 10,
          pid: 77,
          logger,
        }
      );

      expect(sent).toHaveLength(1);
      expect(sent[0].base64).toBe('');
      expect(sent[0].meta.error).toContain('<USER_DIR>');
      expect(sent[0].meta.error).not.toContain('alice');
      expect(logger.error).toHaveBeenCalledTimes(1);
      const errMeta = logger.error.mock.calls[0][1] as { errorChain: unknown[] };
      expect(errMeta.errorChain.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(errMeta.errorChain)).toContain('<USER_DIR>');
      expect(JSON.stringify(errMeta.errorChain)).not.toContain('alice');

      // Invalid message matrix
      const invalidMessages: unknown[] = [
        null,
        {
          type: 'noop',
          id: 1,
          path: 'C:\\Users\\alice\\Games\\Secret.exe',
          extPath: 'extract-file-icon',
        },
        {
          type: 'extract',
          id: Number.NaN,
          path: 'C:\\Users\\alice\\Games\\Secret.exe',
          extPath: 'extract-file-icon',
        },
        {
          type: 'extract',
          id: '',
          path: 'C:\\Users\\alice\\Games\\Secret.exe',
          extPath: 'extract-file-icon',
        },
        {
          type: 'extract',
          id: 1,
          path: 'C:\\Users\\alice\\Games\\Secret.exe',
        },
      ];
      const sendSpy = vi.fn();
      for (const badMsg of invalidMessages) {
        handleIconExtractMessage(badMsg, { send: sendSpy, logger, pid: 77 });
      }
      expect(sendSpy).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(invalidMessages.length);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('alice');
    });

    it('survives throwing logger (EPIPE) on both invalid messages and extraction errors', () => {
      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      const throwingLogger = {
        warn: vi.fn(() => {
          throw epipe;
        }),
        error: vi.fn(() => {
          throw epipe;
        }),
      };
      const sendSpy = vi.fn();

      expect(() =>
        handleIconExtractMessage({ type: 'bad' }, { send: sendSpy, logger: throwingLogger, pid: 88 })
      ).not.toThrow();
      expect(throwingLogger.warn).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();

      expect(() =>
        handleIconExtractMessage(
          { type: 'extract', id: 9, path: 'C:\\Users\\alice\\Games\\Secret.exe', extPath: '/ext' },
          {
            loadExtractor: () => () => {
              throw new Error('Extract failed C:\\Users\\alice\\Games\\Secret.exe');
            },
            send: sendSpy,
            logger: throwingLogger,
            now: () => 100,
            pid: 88,
          }
        )
      ).not.toThrow();
      expect(throwingLogger.error).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith({
        id: 9,
        base64: '',
        meta: expect.objectContaining({
          pid: 88,
          error: expect.stringContaining('<USER_DIR>'),
        }),
      });
      expect(JSON.stringify(sendSpy.mock.calls[0][0])).not.toContain('alice');
    });

    it('contains zero path.win32 calls in icon-extractor-worker.ts', () => {
      const source = fs.readFileSync(path.join(__dirname, 'icon-extractor-worker.ts'), 'utf8');
      expect(source).not.toContain('path.win32');
    });
  });

  describe('createWorkerPool cross-OS guards & memoization', () => {
    it('short-circuits non-win32 platforms, honors post-dispose across platforms, and memoizes buildExtractFileIconPath per appPath', async () => {
      const forkImpl = vi.fn();
      const linuxPool = createWorkerPool({
        app: { getAppPath: () => '/opt/YumeShelf/resources/app.asar' },
        sourceRootDir: '/opt/YumeShelf/resources/app.asar/dist',
        targetPlatform: 'linux',
        forkImpl,
        existsSync: () => false,
      });

      const nonWinRes = await linuxPool.enqueueExtraction('/games/test.exe');
      expect(nonWinRes).toEqual({
        base64: '',
        meta: { cause: 'non_win32_platform', platform: 'linux' },
      });
      expect(forkImpl).not.toHaveBeenCalled();

      await linuxPool.dispose();
      const postDispose = await linuxPool.enqueueExtraction('/games/test.exe');
      expect(postDispose.meta?.cause).toBe('pool_disposed');

      // buildExtractFileIconPath cross-OS & per-appPath memoization
      let currentAppPath = 'C:\\Repo\\dist';
      const existsSync = vi.fn((p: string) => p === 'C:\\Repo\\node_modules\\extract-file-icon');
      const winPool = createWorkerPool({
        app: { getAppPath: () => currentAppPath },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl,
        existsSync,
      });

      const first = winPool.buildExtractFileIconPath();
      expect(first).toBe('C:\\Repo\\node_modules\\extract-file-icon');
      // Non-ASAR path: candidate === unpackedCandidate -> only 1 probe for candidate + 1 for devCandidate
      expect(existsSync).toHaveBeenCalledTimes(2);

      // Second call with same appPath -> 0 additional probes
      existsSync.mockClear();
      expect(winPool.buildExtractFileIconPath()).toBe(first);
      expect(existsSync).toHaveBeenCalledTimes(0);

      // Changed appPath invalidates cache and re-probes
      currentAppPath = 'C:\\App\\resources\\app.asar';
      existsSync.mockImplementation(
        (p: string) => p === 'C:\\App\\resources\\app.asar.unpacked\\node_modules\\extract-file-icon'
      );
      expect(winPool.buildExtractFileIconPath()).toBe(
        'C:\\App\\resources\\app.asar.unpacked\\node_modules\\extract-file-icon'
      );
      expect(existsSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('createWorkerPool lifecycle, recycling, cooldown, AbortSignal & dispose()', () => {
    it('recycles timed-out booting worker without disposed -> ready resurrection', async () => {
      vi.useFakeTimers();
      const worker1 = new FakeChildProcess({ pid: 1001, emitExitOnKill: true });
      let worker2!: FakeChildProcess;
      let calls = 0;
      const forkImpl = vi.fn(() => {
        calls++;
        if (calls === 1) return asChildProcess(worker1);
        worker2 = createResponsiveWorker(1002, 'OK_W2');
        return asChildProcess(worker2);
      });

      const pool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        bootTimeoutMs: 100,
        forkImpl,
        existsSync: () => true,
      });

      const reqPromise = pool.enqueueExtraction('C:\\Games\\A.exe');
      // Advance synchronously so transitionToDisposed fires before microtask terminateWorker detaches listener
      vi.advanceTimersByTime(100);
      worker1.emit('message', { type: 'ready' });

      const result = await reqPromise;
      expect(worker1.kill).toHaveBeenCalledTimes(1);
      expect(worker1.send).not.toHaveBeenCalled();
      expect(result.base64).toBe('OK_W2');

      await pool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('drains concurrent batch on 5-attempt boot exhaustion, chains boot-timeout cause, enforces wall-clock-immune cooldown, and recovers at 30_000ms', async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const spawned: FakeChildProcess[] = [];
      let callCount = 0;

      const forkImpl = vi.fn(() => {
        callCount++;
        if (callCount <= 5) {
          const hung = new FakeChildProcess({ pid: 2000 + callCount, emitExitOnKill: true });
          spawned.push(hung);
          return asChildProcess(hung);
        }
        const healthy = createResponsiveWorker(3000, 'RECOVERED_B64');
        spawned.push(healthy);
        return asChildProcess(healthy);
      });

      const pool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        bootTimeoutMs: 100,
        bootFailureCooldownMs: 30_000,
        forkImpl,
        existsSync: () => true,
      });

      const p1 = pool.enqueueExtraction('C:\\Games\\1.exe');
      const p2 = pool.enqueueExtraction('C:\\Games\\2.exe');
      const p3 = pool.enqueueExtraction('C:\\Games\\3.exe');

      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(100);
      }

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(forkImpl).toHaveBeenCalledTimes(5);
      for (const w of spawned) {
        expect(w.kill).toHaveBeenCalledTimes(1);
      }
      for (const r of [r1, r2, r3]) {
        expect(r).toEqual({
          base64: '',
          meta: expect.objectContaining({
            cause: 'worker_healthcheck_failed',
            mode: 'node-worker',
            error: expect.any(String),
          }),
        });
      }

      const serializedErrors = JSON.stringify(errorSpy.mock.calls);
      expect(serializedErrors).toContain('No healthy icon worker after 5 attempts');
      expect(serializedErrors).toContain('Icon worker boot timed out after 100ms');

      // Wall-clock rollback must not affect monotonic cooldown
      vi.setSystemTime(Date.now() - 3_600_000);
      vi.advanceTimersByTime(29_999);

      const r4 = await pool.enqueueExtraction('C:\\Games\\4.exe');
      expect(r4).toEqual({
        base64: '',
        meta: {
          cause: 'worker_healthcheck_failed',
          requestId: 4,
          mode: 'node-worker',
          error: r1.meta?.error,
        },
      });
      expect(forkImpl).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);

      // Advance 1ms to hit exact 30_000ms expiry -> retries on call #6
      vi.advanceTimersByTime(1);
      const r5 = await pool.enqueueExtraction('C:\\Games\\5.exe');
      expect(forkImpl).toHaveBeenCalledTimes(6);
      expect(r5.base64).toBe('RECOVERED_B64');

      await pool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('supports bootFailureCooldownMs: 0, sanitizes invalid cooldowns to 30_000, and prioritizes dispose() over cooldown', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // bootFailureCooldownMs: 0 -> drains batch, immediate follow-up retries
      let zeroCalls = 0;
      const zeroFork = vi.fn(() => {
        zeroCalls++;
        if (zeroCalls <= 5) {
          return asChildProcess(new FakeChildProcess({ pid: 3100 + zeroCalls, emitExitOnKill: true }));
        }
        return asChildProcess(createResponsiveWorker(3199, 'ZERO_OK'));
      });
      const zeroPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        bootTimeoutMs: 50,
        bootFailureCooldownMs: 0,
        forkImpl: zeroFork,
        existsSync: () => true,
      });
      const zp1 = zeroPool.enqueueExtraction('C:\\Games\\1.exe');
      const zp2 = zeroPool.enqueueExtraction('C:\\Games\\2.exe');
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(50);
      await Promise.all([zp1, zp2]);
      expect(zeroFork).toHaveBeenCalledTimes(5);

      const zp3 = await zeroPool.enqueueExtraction('C:\\Games\\3.exe');
      expect(zeroFork).toHaveBeenCalledTimes(6);
      expect(zp3.base64).toBe('ZERO_OK');
      await zeroPool.dispose();

      // Invalid cooldown values sanitize to 30_000
      for (const badCooldown of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        let calls = 0;
        const forkSpy = vi.fn(() => {
          calls++;
          if (calls <= 5) {
            return asChildProcess(new FakeChildProcess({ pid: 3200 + calls, emitExitOnKill: true }));
          }
          return asChildProcess(createResponsiveWorker(3299, 'SANITIZED_OK'));
        });
        const pool = createWorkerPool({
          app: { getAppPath: () => 'C:\\Repo' },
          sourceRootDir: 'C:\\Repo\\dist',
          targetPlatform: 'win32',
          bootTimeoutMs: 50,
          bootFailureCooldownMs: badCooldown,
          forkImpl: forkSpy,
          existsSync: () => true,
        });
        const p = pool.enqueueExtraction('C:\\Games\\1.exe');
        for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(50);
        await p;
        vi.advanceTimersByTime(29_999);
        const blocked = await pool.enqueueExtraction('C:\\Games\\2.exe');
        expect(blocked.meta?.cause).toBe('worker_healthcheck_failed');
        expect(forkSpy).toHaveBeenCalledTimes(5);
        vi.advanceTimersByTime(1);
        const recovered = await pool.enqueueExtraction('C:\\Games\\3.exe');
        expect(forkSpy).toHaveBeenCalledTimes(6);
        expect(recovered.base64).toBe('SANITIZED_OK');
        await pool.dispose();
      }

      // dispose() precedence over active cooldown
      const cdFork = vi.fn(() =>
        asChildProcess(new FakeChildProcess({ pid: 3300, emitExitOnKill: true }))
      );
      const cdPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        bootTimeoutMs: 50,
        bootFailureCooldownMs: 30_000,
        forkImpl: cdFork,
        existsSync: () => true,
      });
      const cdp = cdPool.enqueueExtraction('C:\\Games\\1.exe');
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(50);
      await cdp;
      await cdPool.dispose();
      const afterDispose = await cdPool.enqueueExtraction('C:\\Games\\2.exe');
      expect(afterDispose.meta?.cause).toBe('pool_disposed');
      expect(cdFork).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('chains booting worker error and exit causes on 5-attempt exhaustion with <USER_DIR> sanitization', async () => {
      vi.useFakeTimers();

      // (1) Booting worker 'error'
      const errSpy1 = vi.spyOn(console, 'error').mockImplementation(() => {});
      const errFork = vi.fn(() => {
        const w = new FakeChildProcess({ pid: 4001, emitExitOnKill: true });
        queueMicrotask(() => {
          w.emit('error', new Error('spawn EACCES C:\\Users\\alice\\AppData\\worker.js'));
        });
        return asChildProcess(w);
      });
      const errPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: errFork,
        existsSync: () => true,
      });
      const resErr = await errPool.enqueueExtraction('C:\\Games\\1.exe');
      expect(errFork).toHaveBeenCalledTimes(5);
      expect(resErr.meta?.cause).toBe('worker_healthcheck_failed');
      const errLog1 = JSON.stringify(errSpy1.mock.calls);
      expect(errLog1).toContain('No healthy icon worker after 5 attempts');
      expect(errLog1).toContain('spawn EACCES <USER_DIR>');
      expect(errLog1).not.toContain('alice');
      await errPool.dispose();
      expect(vi.getTimerCount()).toBe(0);
      errSpy1.mockRestore();

      // (2) Booting worker 'exit'
      const errSpy2 = vi.spyOn(console, 'error').mockImplementation(() => {});
      const exitFork = vi.fn(() => {
        const w = new FakeChildProcess({ pid: 4002, emitExitOnKill: true });
        queueMicrotask(() => {
          w.exitCode = 1;
          w.emit('exit', 1, null);
        });
        return asChildProcess(w);
      });
      const exitPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: exitFork,
        existsSync: () => true,
      });
      const resExit = await exitPool.enqueueExtraction('C:\\Games\\1.exe');
      expect(exitFork).toHaveBeenCalledTimes(5);
      expect(resExit.meta?.cause).toBe('worker_healthcheck_failed');
      const errLog2 = JSON.stringify(errSpy2.mock.calls);
      expect(errLog2).toContain('No healthy icon worker after 5 attempts');
      expect(errLog2).toContain('Icon worker exited during boot (code=1, signal=null)');
      await exitPool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('recovers warm-slot dead-slot after await ensureHealthyIconWorker() without deadlock or false pool_disposed', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});

      let worker1!: FakeChildProcess;
      let calls = 0;
      const forkImpl = vi.fn(() => {
        calls++;
        if (calls === 1) {
          worker1 = createResponsiveWorker(1001, 'WARM_OK');
          return asChildProcess(worker1);
        }
        return asChildProcess(createResponsiveWorker(1002, 'REQ2_OK'));
      });

      const pool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl,
        existsSync: () => true,
      });

      // Warm up worker1
      expect((await pool.enqueueExtraction('C:\\Games\\warm.exe')).base64).toBe('WARM_OK');
      worker1.send.mockClear();

      // Synchronously enqueue req1 + req2, then emit exit before microtasks flush
      const p1 = pool.enqueueExtraction('C:\\Games\\req1.exe');
      const p2 = pool.enqueueExtraction('C:\\Games\\req2.exe');
      worker1.exitCode = 1;
      worker1.emit('exit', 1, null);

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(worker1.send).not.toHaveBeenCalled();
      expect(res1.meta?.cause).toBe('worker_exit');
      expect(res1.meta?.workerPid).toBe(1001);
      expect(forkImpl).toHaveBeenCalledTimes(2);
      expect(res2.base64).toBe('REQ2_OK');

      await pool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears pending.timeout and advances queue immediately on mid-request ready worker exit', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});

      let resolveReq1Sent!: () => void;
      const req1Sent = new Promise<void>((resolve) => {
        resolveReq1Sent = resolve;
      });
      let worker1!: FakeChildProcess;
      let calls = 0;

      const forkImpl = vi.fn(() => {
        calls++;
        if (calls === 1) {
          worker1 = new FakeChildProcess({ pid: 1001, emitExitOnKill: true });
          worker1.send.mockImplementation(() => {
            resolveReq1Sent();
            return true;
          });
          queueMicrotask(() => worker1.emit('message', { type: 'ready' }));
          return asChildProcess(worker1);
        }
        return asChildProcess(createResponsiveWorker(1002, 'WORKER2_B64'));
      });

      const pool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        extractTimeoutMs: 10_000,
        forkImpl,
        existsSync: () => true,
      });

      const p1 = pool.enqueueExtraction('C:\\Games\\1.exe');
      const p2 = pool.enqueueExtraction('C:\\Games\\2.exe');
      await req1Sent;

      worker1.exitCode = 1;
      worker1.emit('exit', 1, null);

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1).toEqual({
        base64: '',
        meta: {
          cause: 'worker_exit',
          requestId: 1,
          mode: 'node-worker',
          workerPid: 1001,
          code: 1,
          signal: null,
        },
      });
      expect(forkImpl).toHaveBeenCalledTimes(2);
      expect(res2.base64).toBe('WORKER2_B64');
      // Strictly before pool.dispose(), pending.timeout must already be cleared
      expect(vi.getTimerCount()).toBe(0);

      await pool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('recycles timed-out, send-throwing, and ready-error workers cleanly with sanitized diagnostics', async () => {
      vi.useFakeTimers();

      // 1. Timeout recycling
      vi.spyOn(console, 'error').mockImplementation(() => {});
      let tCalls = 0;
      let hungWorker!: FakeChildProcess;
      const timeoutFork = vi.fn(() => {
        tCalls++;
        if (tCalls === 1) {
          hungWorker = new FakeChildProcess({ pid: 5001, emitExitOnKill: true });
          queueMicrotask(() => hungWorker.emit('message', { type: 'ready' }));
          return asChildProcess(hungWorker);
        }
        return asChildProcess(createResponsiveWorker(5002, 'AFTER_TIMEOUT'));
      });
      const timeoutPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        extractTimeoutMs: 200,
        forkImpl: timeoutFork,
        existsSync: () => true,
      });
      const tp1 = timeoutPool.enqueueExtraction('C:\\Games\\hung.exe');
      const tp2 = timeoutPool.enqueueExtraction('C:\\Games\\next.exe');
      await vi.advanceTimersByTimeAsync(200);
      const [tr1, tr2] = await Promise.all([tp1, tp2]);
      expect(tr1.meta?.cause).toBe('timeout');
      expect(hungWorker.kill).toHaveBeenCalledTimes(1);
      expect(tr2.base64).toBe('AFTER_TIMEOUT');
      await timeoutPool.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // 2. Synchronous worker.send() throw recycling
      let sCalls = 0;
      const sendFork = vi.fn(() => {
        sCalls++;
        if (sCalls === 1) {
          const w = new FakeChildProcess({ pid: 5101, emitExitOnKill: true });
          w.send.mockImplementation(() => {
            throw new Error('IPC send failed for C:\\Users\\alice\\Games\\X.exe');
          });
          queueMicrotask(() => w.emit('message', { type: 'ready' }));
          return asChildProcess(w);
        }
        return asChildProcess(createResponsiveWorker(5102, 'AFTER_SEND_FAIL'));
      });
      const sendPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: sendFork,
        existsSync: () => true,
      });
      const [sr1, sr2] = await Promise.all([
        sendPool.enqueueExtraction('C:\\Games\\1.exe'),
        sendPool.enqueueExtraction('C:\\Games\\2.exe'),
      ]);
      expect(sr1.meta?.cause).toBe('worker_send_failed');
      expect(sr1.meta?.error).toContain('<USER_DIR>');
      expect(sr1.meta?.error).not.toContain('alice');
      expect(sr2.base64).toBe('AFTER_SEND_FAIL');
      await sendPool.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // 3. 'ready' worker 'error' recycling & positive sanitized logging
      vi.restoreAllMocks();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      let resolveSent!: () => void;
      const sentBarrier = new Promise<void>((resolve) => {
        resolveSent = resolve;
      });
      let errWorker!: FakeChildProcess;
      let eCalls = 0;
      const errFork = vi.fn(() => {
        eCalls++;
        if (eCalls === 1) {
          errWorker = new FakeChildProcess({ pid: 5201, emitExitOnKill: true });
          errWorker.send.mockImplementation(() => {
            resolveSent();
            return true;
          });
          queueMicrotask(() => errWorker.emit('message', { type: 'ready' }));
          return asChildProcess(errWorker);
        }
        return asChildProcess(createResponsiveWorker(5202, 'AFTER_WORKER_ERR'));
      });
      const errPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: errFork,
        existsSync: () => true,
      });
      const ep1 = errPool.enqueueExtraction('C:\\Games\\1.exe');
      const ep2 = errPool.enqueueExtraction('C:\\Games\\2.exe');
      await sentBarrier;

      errWorker.emit('error', new Error('ERR_IPC_CHANNEL_CLOSED at C:\\Users\\alice\\AppData\\worker.js'));
      const [er1, er2] = await Promise.all([ep1, ep2]);

      expect(errorSpy).toHaveBeenCalledWith(
        '[MAIN][NODE-WORKER] Worker error:',
        expect.objectContaining({
          workerId: expect.any(Number),
          status: 'ready',
          errorChain: expect.any(Array),
        })
      );
      const errLog = JSON.stringify(errorSpy.mock.calls);
      expect(errLog).toContain('<USER_DIR>');
      expect(errLog).not.toContain('alice');
      expect(er1.meta).toEqual(
        expect.objectContaining({
          cause: 'worker_error',
          error: expect.stringContaining('<USER_DIR>'),
        })
      );
      expect(er1.meta?.error).not.toContain('alice');
      expect(errWorker.kill).toHaveBeenCalledTimes(1);
      expect(er2.base64).toBe('AFTER_WORKER_ERR');
      expect(vi.getTimerCount()).toBe(0);
      await errPool.dispose();
    });

    it('sanitizes piped worker stdout/stderr and survives synchronous EPIPE on detached pipes', async () => {
      vi.useFakeTimers();
      let worker!: FakeChildProcess;
      let resolveSent!: () => void;
      const sentBarrier = new Promise<void>((resolve) => {
        resolveSent = resolve;
      });
      let pendingId = 0;

      const forkImpl = vi.fn(() => {
        worker = new FakeChildProcess({ pid: 6001, emitExitOnKill: true });
        worker.send.mockImplementation((rawMsg: unknown) => {
          pendingId = (rawMsg as { id: number }).id;
          resolveSent();
          return true;
        });
        queueMicrotask(() => worker.emit('message', { type: 'ready' }));
        return asChildProcess(worker);
      });

      const pool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl,
        existsSync: () => true,
      });

      const reqPromise = pool.enqueueExtraction('C:\\Games\\A.exe');
      await sentBarrier;

      const capturedStdout: string[] = [];
      const capturedStderr: string[] = [];
      const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        capturedStdout.push(String(chunk));
        return true;
      });
      const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
        capturedStderr.push(String(chunk));
        return true;
      });
      try {
        worker.stdout.emit('data', Buffer.from('Worker log C:\\Users\\alice\\Games\\Secret.exe\n'));
        worker.stderr.emit('data', Buffer.from('Worker err C:\\Users\\alice\\Games\\Secret.exe\n'));
      } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
      }

      expect(capturedStdout.join('')).toContain('<USER_DIR>');
      expect(capturedStdout.join('')).not.toContain('alice');
      expect(capturedStderr.join('')).toContain('<USER_DIR>');
      expect(capturedStderr.join('')).not.toContain('alice');

      // Synchronous EPIPE resilience
      const stdoutEpipe = vi.spyOn(process.stdout, 'write').mockImplementation(() => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      });
      const stderrEpipe = vi.spyOn(process.stderr, 'write').mockImplementation(() => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      });
      try {
        expect(() => worker.stdout.emit('data', Buffer.from('out\n'))).not.toThrow();
        expect(() => worker.stderr.emit('data', Buffer.from('err\n'))).not.toThrow();
        expect(stdoutEpipe).toHaveBeenCalledTimes(1);
        expect(stderrEpipe).toHaveBeenCalledTimes(1);
      } finally {
        stdoutEpipe.mockRestore();
        stderrEpipe.mockRestore();
      }

      // In-flight extraction still completes cleanly
      worker.emit('message', {
        id: pendingId,
        base64: 'PIPE_RESILIENT_OK',
        meta: { pid: 6001, rawLength: 10, durationMs: 2 },
      });
      expect((await reqPromise).base64).toBe('PIPE_RESILIENT_OK');

      await pool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('handles dispose() during booting (sync exit, stubborn SIGKILL, and ESRCH on SIGKILL), during pending recycled-worker SIGKILL, and during in-flight request', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // 1. dispose() during booting with sync exit
      const bootWorker = new FakeChildProcess({ pid: 7001, emitExitOnKill: true });
      const bootFork = vi.fn(() => asChildProcess(bootWorker));
      const bootPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: bootFork,
        existsSync: () => true,
      });
      const bp = bootPool.enqueueExtraction('C:\\Games\\1.exe');
      await bootPool.dispose();
      expect((await bp).meta?.cause).toBe('pool_disposed');
      expect(bootFork).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      // 2. Stubborn worker SIGKILL escalation + ESRCH throw on SIGKILL
      for (const throwEsrchOnSigkill of [false, true]) {
        const stubborn = new FakeChildProcess({ pid: 7002, emitExitOnKill: false });
        if (throwEsrchOnSigkill) {
          stubborn.kill.mockImplementation((sig?: NodeJS.Signals | number) => {
            if (sig === 'SIGKILL') {
              throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
            }
            return true;
          });
        }
        const stubbornPool = createWorkerPool({
          app: { getAppPath: () => 'C:\\Repo' },
          sourceRootDir: 'C:\\Repo\\dist',
          targetPlatform: 'win32',
          killTimeoutMs: 300,
          forkImpl: () => asChildProcess(stubborn),
          existsSync: () => true,
        });
        const sp = stubbornPool.enqueueExtraction('C:\\Games\\stubborn.exe');
        let disposeResolved = false;
        const dp = stubbornPool.dispose().then(() => {
          disposeResolved = true;
        });
        await Promise.resolve();
        expect(disposeResolved).toBe(false);
        await vi.advanceTimersByTimeAsync(300);
        await dp;
        expect(disposeResolved).toBe(true);
        expect(stubborn.kill).toHaveBeenLastCalledWith('SIGKILL');
        expect((await sp).meta?.cause).toBe('pool_disposed');
        expect(vi.getTimerCount()).toBe(0);
      }

      // 3. dispose() while previously recycled stubborn worker's killTimeoutMs timer is still pending
      const recycledStubborn = new FakeChildProcess({ pid: 7003, emitExitOnKill: false });
      const recycledFork = vi.fn(() => {
        queueMicrotask(() => recycledStubborn.emit('message', { type: 'ready' }));
        return asChildProcess(recycledStubborn);
      });
      const recycledPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        extractTimeoutMs: 100,
        killTimeoutMs: 400,
        forkImpl: recycledFork,
        existsSync: () => true,
      });
      const rp = recycledPool.enqueueExtraction('C:\\Games\\timedout.exe');
      await vi.advanceTimersByTimeAsync(100);
      expect((await rp).meta?.cause).toBe('timeout');

      let recycledDisposeDone = false;
      const rdp = recycledPool.dispose().then(() => {
        recycledDisposeDone = true;
      });
      await Promise.resolve();
      expect(recycledDisposeDone).toBe(false);
      expect(recycledStubborn.kill).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(400);
      await rdp;
      expect(recycledDisposeDone).toBe(true);
      expect(recycledStubborn.kill).toHaveBeenLastCalledWith('SIGKILL');
      expect(vi.getTimerCount()).toBe(0);

      // 4. dispose() during in-flight request + post-dispose enqueueExtraction
      let resolveInFlightSent!: () => void;
      const inFlightSent = new Promise<void>((resolve) => {
        resolveInFlightSent = resolve;
      });
      const inFlightWorker = new FakeChildProcess({ pid: 7004, emitExitOnKill: true });
      inFlightWorker.send.mockImplementation(() => {
        resolveInFlightSent();
        return true;
      });
      const inFlightFork = vi.fn(() => {
        queueMicrotask(() => inFlightWorker.emit('message', { type: 'ready' }));
        return asChildProcess(inFlightWorker);
      });
      const inFlightPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: inFlightFork,
        existsSync: () => true,
      });
      const ifp = inFlightPool.enqueueExtraction('C:\\Games\\inflight.exe');
      await inFlightSent;
      await inFlightPool.dispose();
      expect((await ifp).meta?.cause).toBe('pool_disposed');
      expect(inFlightFork).toHaveBeenCalledTimes(1);

      const postRes = await inFlightPool.enqueueExtraction('C:\\Games\\after.exe');
      expect(postRes.meta?.cause).toBe('pool_disposed');
      expect(inFlightFork).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('supports AbortSignal pre-abort, mid-queue eviction, mid-boot abort, and symmetric listener cleanup across dispose and boot exhaustion', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // (a) Pre-aborted signal
      const preFork = vi.fn();
      const prePool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: preFork,
        existsSync: () => true,
      });
      const preController = new AbortController();
      preController.abort();
      const preRes = await prePool.enqueueExtraction('C:\\Games\\pre.exe', preController.signal);
      expect(preRes.meta?.cause).toBe('aborted');
      expect(preFork).not.toHaveBeenCalled();
      expect(getEventListeners(preController.signal, 'abort')).toHaveLength(0);
      await prePool.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // (b) Mid-queue abort eviction + live Request #3 listener detachment on normal dequeue
      let resolveReq1Sent!: () => void;
      const req1Sent = new Promise<void>((resolve) => {
        resolveReq1Sent = resolve;
      });
      const sentIds: number[] = [];
      const queueWorker = new FakeChildProcess({ pid: 8001, emitExitOnKill: true });
      queueWorker.send.mockImplementation((rawMsg: unknown) => {
        const msg = rawMsg as { id: number };
        sentIds.push(msg.id);
        if (msg.id === 1) {
          resolveReq1Sent();
        } else {
          queueMicrotask(() => {
            queueWorker.emit('message', {
              id: msg.id,
              base64: 'REQ3_LIVE_B64',
              meta: { pid: 8001, rawLength: 13, durationMs: 1 },
            });
          });
        }
        return true;
      });
      const queuePool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: () => {
          queueMicrotask(() => queueWorker.emit('message', { type: 'ready' }));
          return asChildProcess(queueWorker);
        },
        existsSync: () => true,
      });

      const qp1 = queuePool.enqueueExtraction('C:\\Games\\1.exe');
      await req1Sent;

      const controller2 = new AbortController();
      const controller3 = new AbortController();
      const qp2 = queuePool.enqueueExtraction('C:\\Games\\2.exe', controller2.signal);
      const qp3 = queuePool.enqueueExtraction('C:\\Games\\3.exe', controller3.signal);

      expect(getEventListeners(controller2.signal, 'abort')).toHaveLength(1);
      expect(getEventListeners(controller3.signal, 'abort')).toHaveLength(1);

      controller2.abort();
      const qr2 = await qp2;
      expect(qr2.meta?.cause).toBe('aborted');
      expect(getEventListeners(controller2.signal, 'abort')).toHaveLength(0);

      // Finish Request #1 -> Request #3 runs immediately and detaches its abort listener
      queueWorker.emit('message', {
        id: 1,
        base64: 'REQ1_DONE',
        meta: { pid: 8001, rawLength: 9, durationMs: 1 },
      });
      const [qr1, qr3] = await Promise.all([qp1, qp3]);
      expect(qr1.base64).toBe('REQ1_DONE');
      expect(qr3.base64).toBe('REQ3_LIVE_B64');
      expect(sentIds).toEqual([1, 3]);
      expect(getEventListeners(controller3.signal, 'abort')).toHaveLength(0);
      await queuePool.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // (c) Mid-boot abort preserves newly ready healthy worker and advances Request #2 on it
      const bootWorker = new FakeChildProcess({ pid: 8002, emitExitOnKill: true });
      const bootSentIds: number[] = [];
      bootWorker.send.mockImplementation((rawMsg: unknown) => {
        const msg = rawMsg as { id: number };
        bootSentIds.push(msg.id);
        queueMicrotask(() => {
          bootWorker.emit('message', {
            id: msg.id,
            base64: 'MID_BOOT_REQ2_B64',
            meta: { pid: 8002, rawLength: 17, durationMs: 2 },
          });
        });
        return true;
      });
      const bootFork = vi.fn(() => asChildProcess(bootWorker));
      const midBootPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: bootFork,
        existsSync: () => true,
      });

      const bootCtrl1 = new AbortController();
      const mb1 = midBootPool.enqueueExtraction('C:\\Games\\boot1.exe', bootCtrl1.signal);
      const mb2 = midBootPool.enqueueExtraction('C:\\Games\\boot2.exe');
      // Abort req1 while worker is still booting, then emit ready
      bootCtrl1.abort();
      bootWorker.emit('message', { type: 'ready' });

      const [mbr1, mbr2] = await Promise.all([mb1, mb2]);
      expect(mbr1.meta?.cause).toBe('aborted');
      expect(getEventListeners(bootCtrl1.signal, 'abort')).toHaveLength(0);
      expect(bootSentIds).toEqual([2]);
      expect(bootFork).toHaveBeenCalledTimes(1);
      expect(bootWorker.kill).not.toHaveBeenCalled();
      expect(mbr2.base64).toBe('MID_BOOT_REQ2_B64');
      await midBootPool.dispose();
      expect(vi.getTimerCount()).toBe(0);

      // (d1) dispose() detaches queued AbortSignal listeners
      const dispWorker = new FakeChildProcess({ pid: 8003, emitExitOnKill: true });
      const dispPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        forkImpl: () => asChildProcess(dispWorker),
        existsSync: () => true,
      });
      const dp1 = dispPool.enqueueExtraction('C:\\Games\\d1.exe');
      const dispCtrl2 = new AbortController();
      const dp2 = dispPool.enqueueExtraction('C:\\Games\\d2.exe', dispCtrl2.signal);
      expect(getEventListeners(dispCtrl2.signal, 'abort')).toHaveLength(1);
      await dispPool.dispose();
      await Promise.all([dp1, dp2]);
      expect(getEventListeners(dispCtrl2.signal, 'abort')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);

      // (d2) 5-attempt boot-exhaustion batch drain detaches queued AbortSignal listeners
      const exhPool = createWorkerPool({
        app: { getAppPath: () => 'C:\\Repo' },
        sourceRootDir: 'C:\\Repo\\dist',
        targetPlatform: 'win32',
        bootTimeoutMs: 50,
        forkImpl: () => asChildProcess(new FakeChildProcess({ pid: 8004, emitExitOnKill: true })),
        existsSync: () => true,
      });
      const ep1 = exhPool.enqueueExtraction('C:\\Games\\e1.exe');
      const exhCtrl2 = new AbortController();
      const ep2 = exhPool.enqueueExtraction('C:\\Games\\e2.exe', exhCtrl2.signal);
      expect(getEventListeners(exhCtrl2.signal, 'abort')).toHaveLength(1);
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(50);
      await Promise.all([ep1, ep2]);
      expect(getEventListeners(exhCtrl2.signal, 'abort')).toHaveLength(0);
      await exhPool.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
