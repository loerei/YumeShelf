import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ensureWritable,
  ensureWritableSync,
  syncSleep,
  resilientRename,
  resilientRenameSync,
  sweepOrphanedSaveTmpFiles,
} from './fs-utils';

function makeErrno(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? `${code}: operation failed`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('fs-utils', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('ensureWritable & ensureWritableSync', () => {
    it('clears read-only attribute via chmod when write bits are missing (async)', async () => {
      const chmod = vi.fn().mockResolvedValue(undefined);
      const stat = vi.fn().mockResolvedValue({ mode: 0o444 });
      const mockPromises = { stat, chmod };

      await ensureWritable('C:\\Users\\alice\\save.dat', mockPromises);

      expect(stat).toHaveBeenCalledWith('C:\\Users\\alice\\save.dat');
      expect(chmod).toHaveBeenCalledWith('C:\\Users\\alice\\save.dat', 0o444 | 0o200);
    });

    it('does not call chmod when file already has write bits (async)', async () => {
      const chmod = vi.fn();
      const stat = vi.fn().mockResolvedValue({ mode: 0o644 });
      const mockPromises = { stat, chmod };

      await ensureWritable('/tmp/save.dat', mockPromises);

      expect(chmod).not.toHaveBeenCalled();
    });

    it('ignores ENOENT on stat (async & sync)', async () => {
      const stat = vi.fn().mockRejectedValue(makeErrno('ENOENT'));
      const chmod = vi.fn();
      await expect(
        ensureWritable('/missing', { stat, chmod })
      ).resolves.toBeUndefined();
      expect(chmod).not.toHaveBeenCalled();

      const statSync = vi.fn().mockImplementation(() => {
        throw makeErrno('ENOENT');
      });
      const chmodSync = vi.fn();
      expect(() =>
        ensureWritableSync('/missing', { statSync, chmodSync } as unknown as typeof fs)
      ).not.toThrow();
      expect(chmodSync).not.toHaveBeenCalled();
    });

    it('clears read-only attribute via chmodSync when write bits are missing (sync)', () => {
      const statSync = vi.fn().mockReturnValue({ mode: 0o444 });
      const chmodSync = vi.fn();
      const mockFs = { statSync, chmodSync } as unknown as typeof fs;

      ensureWritableSync('/tmp/readonly.json', mockFs);

      expect(chmodSync).toHaveBeenCalledWith('/tmp/readonly.json', 0o444 | 0o200);
    });

    it('grants owner-write-only 0o600 on 0o400 read-only secret files without widening group/world bits (async & sync)', async () => {
      const chmod = vi.fn().mockResolvedValue(undefined);
      const stat = vi.fn().mockResolvedValue({ mode: 0o400 });
      await ensureWritable('/vault/secrets.enc', { stat, chmod });
      expect(chmod).toHaveBeenCalledTimes(1);
      const asyncMode = chmod.mock.calls[0][1] as number;
      expect(asyncMode).toBe(0o600);
      expect(asyncMode & 0o077).toBe(0);

      const chmodSync = vi.fn();
      const statSync = vi.fn().mockReturnValue({ mode: 0o400 });
      ensureWritableSync('/vault/secrets.enc', { statSync, chmodSync } as unknown as typeof fs);
      expect(chmodSync).toHaveBeenCalledTimes(1);
      const syncMode = chmodSync.mock.calls[0][1] as number;
      expect(syncMode).toBe(0o600);
      expect(syncMode & 0o077).toBe(0);
    });

    it('handles undefined stat.mode and omitted stat/chmod cleanly (async)', async () => {
      const chmod = vi.fn().mockResolvedValue(undefined);
      const stat = vi.fn().mockResolvedValue({ mode: undefined });
      await expect(ensureWritable('/tmp/no-mode.dat', { stat, chmod })).resolves.toBeUndefined();
      expect(chmod).not.toHaveBeenCalled();

      await expect(ensureWritable('/tmp/no-stat.dat', { chmod })).resolves.toBeUndefined();
      await expect(ensureWritable('/tmp/no-chmod.dat', { stat })).resolves.toBeUndefined();
      expect(chmod).not.toHaveBeenCalled();
    });
  });

  describe('syncSleep', () => {
    it('returns early for non-positive or non-finite values without calling Atomics.wait', () => {
      const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
      syncSleep(0);
      syncSleep(-10);
      syncSleep(Number.NaN);
      syncSleep(Number.POSITIVE_INFINITY);
      expect(waitSpy).not.toHaveBeenCalled();
    });

    it('delegates positive finite durations to Atomics.wait', () => {
      const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
      syncSleep(15);
      expect(waitSpy).toHaveBeenCalledTimes(1);
      expect(waitSpy.mock.calls[0][3]).toBe(15);
    });
  });

  describe('resilientRename (async)', () => {
    it('succeeds immediately when rename does not fail', async () => {
      const rename = vi.fn().mockResolvedValue(undefined);
      const mockFs = { promises: { rename } };

      await resilientRename('/a.tmp', '/a.json', 5, 50, mockFs, () => 0);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(rename).toHaveBeenCalledWith('/a.tmp', '/a.json');
    });

    it('retries on transient EBUSY/EACCES with exponential backoff and jitter', async () => {
      vi.useFakeTimers();
      let calls = 0;
      const rename = vi.fn().mockImplementation(async () => {
        calls++;
        if (calls < 3) {
          throw makeErrno(calls === 1 ? 'EBUSY' : 'EACCES');
        }
      });
      const mockFs = { promises: { rename } };
      const jitterFn = vi.fn().mockReturnValue(5);

      const promise = resilientRename('/a.tmp', '/a.json', 5, 20, mockFs, jitterFn);

      await vi.advanceTimersByTimeAsync(25); // 20 + 5
      await vi.advanceTimersByTimeAsync(45); // 40 + 5
      await promise;

      expect(rename).toHaveBeenCalledTimes(3);
      expect(jitterFn).toHaveBeenCalledTimes(2);
    });

    it('clamps maxRetries=0 to 1 attempt and NaN to 5 attempts', async () => {
      vi.useFakeTimers();

      const renameZero = vi.fn().mockRejectedValue(makeErrno('EBUSY'));
      const mockFsZero = { promises: { rename: renameZero } };
      await expect(resilientRename('/a.tmp', '/a.json', 0, 10, mockFsZero, () => 0)).rejects.toThrow();
      expect(renameZero).toHaveBeenCalledTimes(1);

      const renameNaN = vi.fn().mockRejectedValue(makeErrno('EBUSY'));
      const mockFsNaN = { promises: { rename: renameNaN } };
      const pNaN = resilientRename('/a.tmp', '/a.json', Number.NaN, 10, mockFsNaN, () => 0);
      const caught = pNaN.catch((e) => e);
      await vi.runAllTimersAsync();
      const err = await caught;
      expect((err as NodeJS.ErrnoException).code).toBe('EBUSY');
      expect(renameNaN).toHaveBeenCalledTimes(5);
    });

    it('clears read-only destination on EPERM via chmod and replaces without exhausting retry budget', async () => {
      let destMode = 0o444;
      let attempts = 0;
      const rename = vi.fn().mockImplementation(async () => {
        attempts++;
        if ((destMode & 0o222) === 0) {
          throw makeErrno('EPERM', 'EPERM: operation not permitted');
        }
      });
      const stat = vi.fn().mockImplementation(async () => ({ mode: destMode }));
      const chmod = vi.fn().mockImplementation(async (_p: string, newMode: number) => {
        destMode = newMode;
      });
      const mockFs = { promises: { rename, stat, chmod } };

      await resilientRename('/a.tmp', '/dest.json', 5, 10, mockFs, () => 0);

      expect(chmod).toHaveBeenCalledWith('/dest.json', 0o444 | 0o200);
      expect(attempts).toBe(2);
    });

    it('handles EXDEV with staging copy, ensureWritable on staging/dest/src, r+ open/sync/close, and source unlink', async () => {
      vi.useFakeTimers();
      let stagingMode = 0o444;
      let destMode = 0o444;
      let srcMode = 0o444;
      let destRenameCalls = 0;

      const handle = {
        sync: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };

      const callOrder: string[] = [];
      const rename = vi.fn().mockImplementation(async (s: string, d: string) => {
        if (s === '/src/a.tmp') {
          throw makeErrno('EXDEV');
        }
        destRenameCalls++;
        if (destRenameCalls === 1) {
          throw makeErrno('EBUSY');
        }
        if ((destMode & 0o222) === 0) {
          throw makeErrno('EPERM');
        }
        callOrder.push(`rename:${d}`);
      });
      const copyFile = vi.fn().mockImplementation(async () => {
        callOrder.push('copyFile');
      });
      const stat = vi.fn().mockImplementation(async (p: string) => {
        if (p.includes('.tmp.')) return { mode: stagingMode };
        if (p === '/dest/a.json') return { mode: destMode };
        return { mode: srcMode };
      });
      const chmod = vi.fn().mockImplementation(async (p: string, mode: number) => {
        callOrder.push(`chmod:${p}`);
        if (p.includes('.tmp.')) stagingMode = mode;
        else if (p === '/dest/a.json') destMode = mode;
        else srcMode = mode;
      });
      const open = vi.fn().mockImplementation(async (p: string, flags: string) => {
        expect(flags).toBe('r+');
        expect((stagingMode & 0o222) !== 0).toBe(true);
        callOrder.push(`open:${p}`);
        return handle;
      });
      const unlink = vi.fn().mockImplementation(async (p: string) => {
        expect((srcMode & 0o222) !== 0).toBe(true);
        callOrder.push(`unlink:${p}`);
      });

      const mockFs = {
        promises: { rename, copyFile, stat, chmod, open, unlink },
      };

      const p = resilientRename('/src/a.tmp', '/dest/a.json', 5, Number.NaN, mockFs, () => 0);
      await vi.runAllTimersAsync();
      await p;

      expect(copyFile.mock.calls[0][1]).toMatch(/_exdev_[0-9a-f]{12}$/);
      expect(handle.sync).toHaveBeenCalledTimes(1);
      expect(handle.close).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledWith('/src/a.tmp');
      expect(destRenameCalls).toBe(3); // EBUSY (clamped >=1ms) -> EPERM (chmod dest) -> success
      expect(callOrder[0]).toBe('copyFile');
    });

    it('closes staging handle and unlinks staging file on EXDEV error recovery', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const handle = {
        sync: vi.fn().mockRejectedValue(new Error('EIO at C:\\Users\\bob\\disk')),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const rename = vi.fn().mockRejectedValue(makeErrno('EXDEV'));
      const copyFile = vi.fn().mockResolvedValue(undefined);
      const stat = vi.fn().mockResolvedValue({ mode: 0o644 });
      const chmod = vi.fn();
      const open = vi.fn().mockResolvedValue(handle);
      const unlink = vi.fn().mockResolvedValue(undefined);

      const mockFs = {
        promises: { rename, copyFile, stat, chmod, open, unlink },
      };

      await expect(
        resilientRename('/src/a.tmp', '/dest/a.json', 3, 10, mockFs, () => 0)
      ).rejects.toThrow('EIO');

      expect(handle.close).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledTimes(1);
      expect(unlink.mock.calls[0][0]).toContain('/dest/a.json.tmp.');
      warnSpy.mockRestore();
    });

    it('rethrows original EXDEV before entering staging when open or copyFile is omitted', async () => {
      vi.useFakeTimers();

      const renameNoOpen = vi.fn().mockRejectedValue(makeErrno('EXDEV', 'cross-device link'));
      const copyFileNoOpen = vi.fn().mockResolvedValue(undefined);
      const statNoOpen = vi.fn().mockResolvedValue({ mode: 0o644 });
      const chmodNoOpen = vi.fn().mockResolvedValue(undefined);
      const unlinkNoOpen = vi.fn().mockResolvedValue(undefined);

      await expect(
        resilientRename(
          '/src/a.tmp',
          '/dest/a.json',
          3,
          10,
          { promises: { rename: renameNoOpen, copyFile: copyFileNoOpen, stat: statNoOpen, chmod: chmodNoOpen, unlink: unlinkNoOpen } },
          () => 0
        )
      ).rejects.toMatchObject({ code: 'EXDEV' });

      expect(copyFileNoOpen).not.toHaveBeenCalled();
      expect(statNoOpen).not.toHaveBeenCalled();
      expect(chmodNoOpen).not.toHaveBeenCalled();
      expect(unlinkNoOpen).not.toHaveBeenCalled();

      const renameNoCopy = vi.fn().mockRejectedValue(makeErrno('EXDEV', 'cross-device link'));
      const openNoCopy = vi.fn();
      const statNoCopy = vi.fn().mockResolvedValue({ mode: 0o644 });
      const chmodNoCopy = vi.fn().mockResolvedValue(undefined);
      const unlinkNoCopy = vi.fn().mockResolvedValue(undefined);

      await expect(
        resilientRename(
          '/src/a.tmp',
          '/dest/a.json',
          3,
          10,
          { promises: { rename: renameNoCopy, open: openNoCopy, stat: statNoCopy, chmod: chmodNoCopy, unlink: unlinkNoCopy } },
          () => 0
        )
      ).rejects.toMatchObject({ code: 'EXDEV' });

      expect(openNoCopy).not.toHaveBeenCalled();
      expect(statNoCopy).not.toHaveBeenCalled();
      expect(chmodNoCopy).not.toHaveBeenCalled();
      expect(unlinkNoCopy).not.toHaveBeenCalled();
    });

    it('handles EXDEV with omitted unlink on both success and staging-error recovery without TypeError', async () => {
      vi.useFakeTimers();
      const handleOk = {
        sync: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const renameOk = vi.fn().mockImplementation(async (s: string) => {
        if (s === '/src/a.tmp') throw makeErrno('EXDEV');
      });
      await expect(
        resilientRename(
          '/src/a.tmp',
          '/dest/a.json',
          3,
          10,
          {
            promises: {
              rename: renameOk,
              copyFile: vi.fn().mockResolvedValue(undefined),
              open: vi.fn().mockResolvedValue(handleOk),
            },
          },
          () => 0
        )
      ).resolves.toBeUndefined();

      const handleFail = {
        sync: vi.fn().mockRejectedValue(makeErrno('EIO', 'sync failed')),
        close: vi.fn().mockResolvedValue(undefined),
      };
      await expect(
        resilientRename(
          '/src/a.tmp',
          '/dest/a.json',
          3,
          10,
          {
            promises: {
              rename: vi.fn().mockRejectedValue(makeErrno('EXDEV')),
              copyFile: vi.fn().mockResolvedValue(undefined),
              open: vi.fn().mockResolvedValue(handleFail),
            },
          },
          () => 0
        )
      ).rejects.toThrow('sync failed');
      expect(handleFail.close).toHaveBeenCalledTimes(1);
    });

    it('transfers staging handle ownership before primary handle.close() so close rejection never double-closes', async () => {
      vi.useFakeTimers();
      const handle = {
        sync: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockRejectedValue(makeErrno('EIO', 'close failed')),
      };
      const rename = vi.fn().mockRejectedValue(makeErrno('EXDEV'));
      const copyFile = vi.fn().mockResolvedValue(undefined);
      const open = vi.fn().mockResolvedValue(handle);
      const unlink = vi.fn().mockResolvedValue(undefined);

      await expect(
        resilientRename(
          '/src/a.tmp',
          '/dest/a.json',
          3,
          10,
          { promises: { rename, copyFile, open, unlink } },
          () => 0
        )
      ).rejects.toThrow('close failed');

      expect(handle.close).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledWith(expect.stringContaining('.tmp.'));
    });

    it('sanitizes user-path canaries in errorChain on EXDEV rollback handle.close and unlink failures', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const handle = {
        sync: vi.fn().mockRejectedValue(makeErrno('EIO', 'sync failed at C:\\Users\\alice\\staging')),
        close: vi.fn().mockRejectedValue(makeErrno('EIO', 'close failed at C:\\Users\\alice\\staging')),
      };
      const rename = vi.fn().mockRejectedValue(makeErrno('EXDEV'));
      const copyFile = vi.fn().mockResolvedValue(undefined);
      const open = vi.fn().mockResolvedValue(handle);
      const unlink = vi.fn().mockRejectedValue(makeErrno('EPERM', 'unlink failed at C:\\Users\\alice\\staging'));

      await expect(
        resilientRename(
          'C:\\Users\\alice\\src.tmp',
          'C:\\Users\\alice\\dest.json',
          3,
          10,
          { promises: { rename, copyFile, open, unlink } },
          () => 0
        )
      ).rejects.toThrow('sync failed');

      expect(warnSpy).toHaveBeenCalledTimes(2);
      for (const call of warnSpy.mock.calls) {
        const payload = call[1] as { stagingPath?: string; errorChain?: unknown[] };
        expect(Array.isArray(payload.errorChain)).toBe(true);
        const serialized = JSON.stringify(call);
        expect(serialized).toContain('<USER_DIR>');
        expect(serialized).not.toContain('alice');
      }
      warnSpy.mockRestore();
    });
  });

  describe('resilientRenameSync', () => {
    it('retries with bounded syncSleepFn and enforces <= 75ms total stall budget', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const sleepCalls: number[] = [];
      const renameSync = vi.fn().mockImplementation(() => {
        throw makeErrno('EBUSY', 'EBUSY on C:\\Users\\alice\\save.json');
      });
      const mockFs = { renameSync } as unknown as typeof fs;

      expect(() =>
        resilientRenameSync(
          'C:\\Users\\alice\\a.tmp',
          'C:\\Users\\alice\\a.json',
          10, // clamped to 3
          100, // clamped to 25
          mockFs,
          (ms) => sleepCalls.push(ms)
        )
      ).toThrow('EBUSY');

      expect(renameSync).toHaveBeenCalledTimes(3);
      expect(sleepCalls).toEqual([25, 25]);
      expect(sleepCalls.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(75);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warnSpy.mock.calls[0]);
      expect(logged).not.toContain('alice');
      expect(logged).toContain('<USER_DIR>');
    });

    it('clears read-only destination on EPERM via chmodSync without exhausting retry budget', () => {
      let destMode = 0o444;
      let attempts = 0;
      const renameSync = vi.fn().mockImplementation(() => {
        attempts++;
        if ((destMode & 0o222) === 0) {
          throw makeErrno('EPERM');
        }
      });
      const statSync = vi.fn().mockImplementation(() => ({ mode: destMode }));
      const chmodSync = vi.fn().mockImplementation((_p: string, m: number) => {
        destMode = m;
      });
      const mockFs = { renameSync, statSync, chmodSync } as unknown as typeof fs;

      resilientRenameSync('/a.tmp', '/dest.json', 3, 10, mockFs, () => {});
      expect(chmodSync).toHaveBeenCalledWith('/dest.json', 0o444 | 0o200);
      expect(attempts).toBe(2);
    });

    it('handles EXDEV synchronously with staging chmod, r+ openSync, fsyncSync, closeSync, and source unlink', () => {
      let stagingMode = 0o444;
      let destMode = 0o444;
      let srcMode = 0o444;
      let destRenameCalls = 0;

      const renameSync = vi.fn().mockImplementation((s: string) => {
        if (s === '/src/a.tmp') throw makeErrno('EXDEV');
        destRenameCalls++;
        if ((destMode & 0o222) === 0) throw makeErrno('EPERM');
      });
      const copyFileSync = vi.fn();
      const statSync = vi.fn().mockImplementation((p: string) => {
        if (p.includes('.tmp.')) return { mode: stagingMode };
        if (p === '/dest/a.json') return { mode: destMode };
        return { mode: srcMode };
      });
      const chmodSync = vi.fn().mockImplementation((p: string, m: number) => {
        if (p.includes('.tmp.')) stagingMode = m;
        else if (p === '/dest/a.json') destMode = m;
        else srcMode = m;
      });
      const openSync = vi.fn().mockImplementation((_p: string, flags: string) => {
        expect(flags).toBe('r+');
        expect((stagingMode & 0o222) !== 0).toBe(true);
        return 42;
      });
      const fsyncSync = vi.fn();
      const closeSync = vi.fn();
      const unlinkSync = vi.fn().mockImplementation(() => {
        expect((srcMode & 0o222) !== 0).toBe(true);
      });
      const existsSync = vi.fn().mockReturnValue(false);

      const mockFs = {
        renameSync,
        copyFileSync,
        statSync,
        chmodSync,
        openSync,
        fsyncSync,
        closeSync,
        unlinkSync,
        existsSync,
      } as unknown as typeof fs;

      resilientRenameSync('/src/a.tmp', '/dest/a.json', Number.NaN, -5, mockFs, () => {});

      expect(copyFileSync.mock.calls[0][1]).toMatch(/_exdev_[0-9a-f]{12}$/);
      expect(openSync).toHaveBeenCalledTimes(1);
      expect(fsyncSync).toHaveBeenCalledWith(42);
      expect(closeSync).toHaveBeenCalledWith(42);
      expect(unlinkSync).toHaveBeenCalledWith('/src/a.tmp');
      expect(destRenameCalls).toBe(2);
    });

    it('transfers raw FD ownership before primary closeSync() in EXDEV so closeSync throw never double-closes', () => {
      const renameSync = vi.fn().mockImplementation(() => {
        throw makeErrno('EXDEV');
      });
      const copyFileSync = vi.fn();
      const statSync = vi.fn().mockReturnValue({ mode: 0o644 });
      const chmodSync = vi.fn();
      const openSync = vi.fn().mockReturnValue(42);
      const fsyncSync = vi.fn();
      const closeSync = vi.fn().mockImplementation(() => {
        throw makeErrno('EIO', 'closeSync failed');
      });
      const existsSync = vi.fn().mockImplementation((p: string) => p.includes('.tmp.'));
      const unlinkSync = vi.fn();

      const mockFs = {
        renameSync,
        copyFileSync,
        statSync,
        chmodSync,
        openSync,
        fsyncSync,
        closeSync,
        existsSync,
        unlinkSync,
      } as unknown as typeof fs;

      expect(() => resilientRenameSync('/src/a.tmp', '/dest/a.json', 3, 10, mockFs, () => {})).toThrow(
        'closeSync failed'
      );

      expect(closeSync).toHaveBeenCalledTimes(1);
      expect(closeSync).toHaveBeenCalledWith(42);
      expect(unlinkSync).toHaveBeenCalledTimes(1);
      expect(unlinkSync).toHaveBeenCalledWith(expect.stringContaining('.tmp.'));
      expect(renameSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('sweepOrphanedSaveTmpFiles', () => {
    it('resolves cleanly when saveDir does not exist (ENOENT)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const readdir = vi.fn().mockRejectedValue(makeErrno('ENOENT'));
      const mockFs = { promises: { readdir } } as unknown as typeof fs;

      await expect(sweepOrphanedSaveTmpFiles('/missing/dir', 1000, Date.now, mockFs)).resolves.toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('unlinks expired .tmp. files, ignores fresh files, non-tmp files, directories, and concurrent ENOENT', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const nowMs = 1_700_000_000_000;
      const maxAge = 24 * 60 * 60 * 1000;

      const entries = [
        'save1.json.tmp.123',
        'save2.json.tmp.fresh',
        'save3.json',
        'dir.tmp.123',
        'vanished.tmp.999',
        'unlinked-race.tmp.888',
      ];
      const readdir = vi.fn().mockResolvedValue(entries);
      const stat = vi.fn().mockImplementation(async (p: string) => {
        const base = path.basename(p);
        if (base === 'save1.json.tmp.123') return { isFile: () => true, mtimeMs: nowMs - maxAge - 1000 };
        if (base === 'save2.json.tmp.fresh') return { isFile: () => true, mtimeMs: nowMs - 1000 };
        if (base === 'dir.tmp.123') return { isFile: () => false, mtimeMs: nowMs - maxAge - 1000 };
        if (base === 'vanished.tmp.999') throw makeErrno('ENOENT');
        if (base === 'unlinked-race.tmp.888') return { isFile: () => true, mtimeMs: nowMs - maxAge - 1000 };
        return { isFile: () => true, mtimeMs: 0 };
      });
      const unlink = vi.fn().mockImplementation(async (p: string) => {
        if (path.basename(p) === 'unlinked-race.tmp.888') {
          throw makeErrno('ENOENT');
        }
      });

      const mockFs = { promises: { readdir, stat, unlink } } as unknown as typeof fs;
      await sweepOrphanedSaveTmpFiles('/saves', maxAge, () => nowMs, mockFs);

      expect(unlink).toHaveBeenCalledTimes(2);
      expect(unlink).toHaveBeenCalledWith(path.join('/saves', 'save1.json.tmp.123'));
      expect(unlink).toHaveBeenCalledWith(path.join('/saves', 'unlinked-race.tmp.888'));
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('falls back to Date.now when now parameter is nullish', async () => {
      const readdir = vi.fn().mockResolvedValue(['old.tmp.1']);
      const stat = vi.fn().mockResolvedValue({ isFile: () => true, mtimeMs: 0 });
      const unlink = vi.fn().mockResolvedValue(undefined);
      const mockFs = { promises: { readdir, stat, unlink } } as unknown as typeof fs;

      await sweepOrphanedSaveTmpFiles('/saves', 1000, null as unknown as () => number, mockFs);
      expect(unlink).toHaveBeenCalledTimes(1);
    });
  });
});
