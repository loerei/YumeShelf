/// <reference types="node" />
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyVersionOverride,
  logBootDiagnostics,
  type BootDiagnosticsApp,
  type BootDiagnosticsPathName,
} from './runtime-bootstrap';
import {
  installSafeConsole,
  type SafeConsoleStream,
  type SafeConsoleTarget,
} from './safe-console';

class FakeStream extends EventEmitter implements SafeConsoleStream {
  readonly writeSpy = vi.fn((_chunk: Buffer | string) => true);

  write(chunk: Buffer | string): boolean {
    return this.writeSpy(chunk);
  }
}

function createFakeConsoleTarget(): {
  target: SafeConsoleTarget;
  originals: Record<keyof SafeConsoleTarget, ReturnType<typeof vi.fn>>;
} {
  const originals = {
    log: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const target: SafeConsoleTarget = {
    log: originals.log,
    info: originals.info,
    warn: originals.warn,
    error: originals.error,
    debug: originals.debug,
  };
  return { target, originals };
}

function parseBootSummary(logSpy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  expect(logSpy).toHaveBeenCalledTimes(1);
  const raw = String(logSpy.mock.calls[0][0]);
  expect(raw.startsWith('[MAIN][BOOT] summary=')).toBe(true);
  return JSON.parse(raw.slice('[MAIN][BOOT] summary='.length)) as Record<string, unknown>;
}

describe('runtime-bootstrap and safe-console', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('logBootDiagnostics', () => {
    it('sanitizes argv, env vars, and app.getPath results/errors and prohibits logs and cache path calls', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const getPathSpy = vi.fn((name: BootDiagnosticsPathName) => {
        if (name === 'temp') {
          throw new Error('Temp failed in C:\\Users\\alice\\AppData\\Local\\Temp');
        }
        return `C:\\Users\\alice\\${name}`;
      });
      const app: BootDiagnosticsApp = {
        isPackaged: false,
        name: 'YumeShelfDev',
        getName: () => 'YumeShelfDev',
        getPath: getPathSpy,
      };

      logBootDiagnostics(app, {
        argv: [
          'C:\\Users\\alice\\AppData\\Local\\YumeShelf.exe',
          '--user-data-dir=C:\\Users\\alice\\profile',
        ],
        env: {
          LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
          APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        },
      });

      const rawOutput = String(logSpy.mock.calls[0][0]);
      expect(rawOutput).not.toContain('alice');

      const summary = parseBootSummary(logSpy);
      expect(summary.argv).toEqual([
        '<USER_DIR>\\AppData\\Local\\YumeShelf.exe',
        '--user-data-dir=<USER_DIR>\\profile',
      ]);
      expect(summary.localAppDataEnv).toBe('<USER_DIR>\\AppData\\Local');
      expect(summary.appDataEnv).toBe('<USER_DIR>\\AppData\\Roaming');
      expect(String(summary.temp).startsWith('ERROR:')).toBe(true);
      expect(String(summary.temp)).toContain('<USER_DIR>');
      expect(String(summary.temp)).not.toContain('alice');
      expect(String(summary.appData)).toContain('<USER_DIR>');
      expect(String(summary.userData)).toContain('<USER_DIR>');
      expect(String(summary.sessionData)).toContain('<USER_DIR>');

      // Side-effect-free path-name prohibition
      expect(getPathSpy).not.toHaveBeenCalledWith('logs');
      expect(getPathSpy).not.toHaveBeenCalledWith('cache');
      expect('cache' in summary).toBe(false);
    });

    it('survives non-Error throws (Object.create(null) and throwing toString) in safeGetPath and preserves null for omitted env vars', () => {
      const nonErrorThrows: unknown[] = [
        Object.create(null),
        {
          toString() {
            throw new Error('boom');
          },
        },
      ];

      for (const thrown of nonErrorThrows) {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const app: BootDiagnosticsApp = {
          isPackaged: true,
          name: 'yumeshelf',
          getName: () => 'yumeshelf',
          getPath: (name: BootDiagnosticsPathName) => {
            if (name === 'temp') {
              throw thrown;
            }
            return `/home/alice/${name}`;
          },
        };

        expect(() =>
          logBootDiagnostics(app, {
            argv: ['electron'],
            env: {},
          })
        ).not.toThrow();

        const summary = parseBootSummary(logSpy);
        expect(summary.temp).toBe('ERROR:');
        expect(summary.localAppDataEnv).toBeNull();
        expect(summary.appDataEnv).toBeNull();
        logSpy.mockRestore();
      }
    });
  });

  describe('applyVersionOverride', () => {
    it('caches both hit and null-miss package.json reads per-closure without cross-call bleed', () => {
      // Hit closure
      const hitRead = vi.fn(() => JSON.stringify({ name: 'yumeshelf', version: '3.9.1' }));
      const devAppHit = { isPackaged: false, getVersion: () => '45.6.1' };
      applyVersionOverride(devAppHit, {
        argv: ['electron'],
        electronVersion: '45.6.1',
        readFileSync: hitRead,
      });

      expect(devAppHit.getVersion()).toBe('3.9.1');
      expect(devAppHit.getVersion()).toBe('3.9.1');
      expect(hitRead).toHaveBeenCalledTimes(1);

      // Miss closure (separate closure, must not see hit cache; caches null miss)
      const missRead = vi.fn(() => {
        throw new Error('ENOENT');
      });
      const devAppMiss = { isPackaged: false, getVersion: () => '45.6.1' };
      applyVersionOverride(devAppMiss, {
        argv: ['electron'],
        electronVersion: '45.6.1',
        readFileSync: missRead,
      });

      expect(devAppMiss.getVersion()).toBe('45.6.1');
      const callsAfterFirstMiss = missRead.mock.calls.length;
      expect(callsAfterFirstMiss).toBeGreaterThan(0);
      expect(devAppMiss.getVersion()).toBe('45.6.1');
      expect(missRead).toHaveBeenCalledTimes(callsAfterFirstMiss);
    });

    it('honors argv CLI version override and packaged isPackaged guard without reading package.json', () => {
      const readFileSync = vi.fn(() => JSON.stringify({ name: 'yumeshelf', version: '1.0.0' }));

      // (a) CLI override arg short-circuits before reading package.json
      const devApp = { isPackaged: false, getVersion: () => '45.6.1' };
      applyVersionOverride(devApp, {
        argv: ['electron', '-9.9.9'],
        electronVersion: '45.6.1',
        readFileSync,
      });
      expect(devApp.getVersion()).toBe('9.9.9');
      expect(readFileSync).not.toHaveBeenCalled();

      // (b) Packaged app skips package.json probe even when version matches electronVersion
      const packagedApp = { isPackaged: true, getVersion: () => '45.6.1' };
      applyVersionOverride(packagedApp, {
        argv: ['electron'],
        electronVersion: '45.6.1',
        readFileSync,
      });
      expect(packagedApp.getVersion()).toBe('45.6.1');
      expect(readFileSync).not.toHaveBeenCalled();
    });
  });

  describe('installSafeConsole', () => {
    it('writes UTF-8 Buffers on win32, swallows EPIPE & primitive broken-pipe strings, falls back to consoleTarget-bound original on non-EPIPE, survives null-proto throws, and is WeakSet-idempotent', () => {
      const stdout = new FakeStream();
      const stderr = new FakeStream();
      const { target, originals } = createFakeConsoleTarget();

      let observedThis: unknown;
      let observedArgs: unknown[] = [];
      const customOriginalLog = vi.fn(function (this: unknown, ...args: unknown[]) {
        observedThis = this;
        observedArgs = args;
      });
      target.log = customOriginalLog;

      installSafeConsole({
        targetPlatform: 'win32',
        consoleTarget: target,
        stdout,
        stderr,
      });

      // UTF-8 Buffer emission on stdout/stderr
      target.log('hello %s', 'world');
      target.error('boom %d', 7);
      expect(stdout.writeSpy).toHaveBeenCalledTimes(1);
      expect(Buffer.isBuffer(stdout.writeSpy.mock.calls[0][0])).toBe(true);
      expect((stdout.writeSpy.mock.calls[0][0] as Buffer).toString('utf8')).toBe('hello world\n');
      expect(stderr.writeSpy).toHaveBeenCalledTimes(1);
      expect(Buffer.isBuffer(stderr.writeSpy.mock.calls[0][0])).toBe(true);
      expect((stderr.writeSpy.mock.calls[0][0] as Buffer).toString('utf8')).toBe('boom 7\n');

      // Stream 'error' events for EPIPE, primitive string 'broken pipe', and Object.create(null) do not throw
      expect(() =>
        stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      ).not.toThrow();
      expect(() =>
        stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      ).not.toThrow();
      expect(() => stdout.emit('error', 'broken pipe')).not.toThrow();
      expect(() => stdout.emit('error', Object.create(null))).not.toThrow();

      // Synchronous EPIPE throw from stdout.write is swallowed without fallback
      stdout.writeSpy.mockImplementationOnce(() => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      });
      expect(() => target.log('epipe')).not.toThrow();
      expect(customOriginalLog).not.toHaveBeenCalled();

      // Primitive string 'Write failed: Broken Pipe' is swallowed as broken pipe (zero fallback)
      stdout.writeSpy.mockImplementationOnce(() => {
        throw 'Write failed: Broken Pipe';
      });
      expect(() => target.log('hello')).not.toThrow();
      expect(customOriginalLog).not.toHaveBeenCalled();

      // Synchronous non-EPIPE throw invokes originalLog bound to consoleTarget
      stdout.writeSpy.mockImplementationOnce(() => {
        throw new Error('EINVAL');
      });
      expect(() => target.log('hello', 42)).not.toThrow();
      expect(customOriginalLog).toHaveBeenCalledTimes(1);
      expect(observedThis).toBe(target);
      expect(observedArgs).toEqual(['hello', 42]);

      // Null-prototype throw from stdout.write is treated as non-EPIPE and falls back once
      customOriginalLog.mockClear();
      stdout.writeSpy.mockImplementationOnce(() => {
        throw Object.create(null);
      });
      expect(() => target.log('null-proto')).not.toThrow();
      expect(customOriginalLog).toHaveBeenCalledTimes(1);

      // Idempotency via WeakSet (no duplicate error listeners or enumerable monkey-patches)
      const wrappedBefore = target.log;
      installSafeConsole({
        targetPlatform: 'win32',
        consoleTarget: target,
        stdout,
        stderr,
      });
      expect(target.log).toBe(wrappedBefore);
      expect(stdout.listenerCount('error')).toBe(1);
      expect(stderr.listenerCount('error')).toBe(1);
      expect(Object.keys(target.log)).not.toContain('__yumeshelfSafeWrapped');
      expect(Object.keys(stdout)).not.toContain('__yumeshelfErrorHandled');
      expect(originals.info).not.toHaveBeenCalled();
    });

    it('delegates directly on linux without attaching stream listeners and performs single-call swallowing on EPIPE and non-EPIPE throws', () => {
      const stdout = new FakeStream();
      const stderr = new FakeStream();
      const { target, originals } = createFakeConsoleTarget();

      installSafeConsole({
        targetPlatform: 'linux',
        consoleTarget: target,
        stdout,
        stderr,
      });

      expect(stdout.listenerCount('error')).toBe(0);
      expect(stderr.listenerCount('error')).toBe(0);

      target.log('linux-ok', 1);
      expect(stdout.writeSpy).not.toHaveBeenCalled();
      expect(originals.log).toHaveBeenCalledTimes(1);
      expect(originals.log).toHaveBeenCalledWith('linux-ok', 1);

      // Swallows synchronous EPIPE
      originals.log.mockClear();
      originals.log.mockImplementationOnce(() => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      });
      expect(() => target.log('x')).not.toThrow();
      expect(originals.log).toHaveBeenCalledTimes(1);

      // Swallows synchronous non-EPIPE (EIO and formatter boom) with zero double-invocation
      for (const err of [
        Object.assign(new Error('write EIO'), { code: 'EIO' }),
        new Error('formatter boom'),
      ]) {
        originals.log.mockClear();
        originals.log.mockImplementationOnce(() => {
          throw err;
        });
        expect(() => target.log('x')).not.toThrow();
        expect(originals.log).toHaveBeenCalledTimes(1);
      }
    });

    it('contains zero child_process or execSync imports or calls in safe-console.ts', () => {
      const source = fs.readFileSync(path.join(__dirname, 'safe-console.ts'), 'utf8');
      expect(source).not.toContain('child_process');
      expect(source).not.toContain('execSync');
    });
  });
});
