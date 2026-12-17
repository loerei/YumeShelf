import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';
export { ensureWritable, resilientRename } from '../core/resilient-rename';
export function syncSleep(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const int32 = new Int32Array(sab);
  Atomics.wait(int32, 0, 0, ms);
}

export function ensureWritableSync(targetPath: string, customFs: typeof fs): void {
  try {
    const stat = customFs.statSync(targetPath);
    if (typeof stat?.mode === 'number' && (stat.mode & 0o222) === 0) {
      customFs.chmodSync(targetPath, stat.mode | 0o200);
    }
  } catch {
    // Ignore ENOENT or stat errors
  }
}

export function resilientRenameSync(
  src: string,
  dest: string,
  maxRetries = 3,
  initialBackoffMs = 25,
  customFs: typeof fs = fs,
  syncSleepFn: (ms: number) => void = syncSleep
): void {
  const safeMaxRetries = Number.isFinite(maxRetries) ? Math.trunc(maxRetries) : 3;
  const boundedMaxRetries = Math.min(3, Math.max(1, safeMaxRetries));
  const safeInitialBackoff = Number.isFinite(initialBackoffMs) ? Math.trunc(initialBackoffMs) : 25;
  let delay = Math.min(25, Math.max(1, safeInitialBackoff));
  let totalStall = 0;

  for (let attempt = 1; attempt <= boundedMaxRetries; attempt++) {
    try {
      customFs.renameSync(src, dest);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EXDEV') {
        const stagingPath = `${dest}.tmp.${Date.now()}_${process.pid}_exdev_${crypto.randomBytes(6).toString('hex')}`;
        let fd: number | null = null;
        try {
          customFs.copyFileSync(src, stagingPath);
          ensureWritableSync(stagingPath, customFs);
          fd = customFs.openSync(stagingPath, 'r+');
          customFs.fsyncSync(fd);
          const openFd = fd;
          fd = null;
          customFs.closeSync(openFd);

          let destRenameSuccess = false;
          let destRenameErr: unknown;
          let destDelay = Math.min(25, Math.max(1, safeInitialBackoff));

          for (let destAttempt = 1; destAttempt <= boundedMaxRetries; destAttempt++) {
            try {
              customFs.renameSync(stagingPath, dest);
              destRenameSuccess = true;
              break;
            } catch (subErr: unknown) {
              destRenameErr = subErr;
              const subCode = (subErr as NodeJS.ErrnoException)?.code;
              if (subCode === 'EPERM') {
                ensureWritableSync(dest, customFs);
              }
              const isLock = subCode === 'EBUSY' || subCode === 'EPERM' || subCode === 'EACCES';
              const sleepMs = Math.min(25, destDelay);
              if (isLock && destAttempt < boundedMaxRetries && totalStall + sleepMs <= 75) {
                totalStall += sleepMs;
                syncSleepFn(sleepMs);
                destDelay = Math.min(25, destDelay * 2);
                continue;
              }
              break;
            }
          }

          if (!destRenameSuccess) {
            throw destRenameErr;
          }

          try {
            ensureWritableSync(src, customFs);
            customFs.unlinkSync(src);
          } catch (unlinkErr: unknown) {
            const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
            if (unlinkCode !== 'ENOENT') {
              console.warn('[fs-utils:resilientRenameSync] Failed to unlink source file after EXDEV copy:', {
                src: sanitizeUserPaths(src),
                errorChain: extractSanitizedCauseChain(unlinkErr),
                code: unlinkCode,
              });
            }
          }
          return;
        } catch (copyErr) {
          if (fd !== null) {
            const openFd = fd;
            fd = null;
            try {
              customFs.closeSync(openFd);
            } catch (closeErr: unknown) {
              console.warn('[fs-utils:resilientRenameSync] Failed to close staging handle during error recovery:', {
                stagingPath: sanitizeUserPaths(stagingPath),
                errorChain: extractSanitizedCauseChain(closeErr),
              });
            }
          }
          try {
            if (customFs.existsSync(stagingPath)) {
              ensureWritableSync(stagingPath, customFs);
              customFs.unlinkSync(stagingPath);
            }
          } catch (unlinkErr: unknown) {
            const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
            if (unlinkCode !== 'ENOENT') {
              console.warn('[fs-utils:resilientRenameSync] Failed to unlink staging temp file during error recovery:', {
                stagingPath: sanitizeUserPaths(stagingPath),
                errorChain: extractSanitizedCauseChain(unlinkErr),
              });
            }
          }
          throw copyErr;
        }
      }

      if (code === 'EPERM') {
        ensureWritableSync(dest, customFs);
      }
      const isLockError = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      const sleepMs = Math.min(25, delay);
      if (isLockError && attempt < boundedMaxRetries && totalStall + sleepMs <= 75) {
        totalStall += sleepMs;
        syncSleepFn(sleepMs);
        delay = Math.min(25, delay * 2);
        continue;
      }

      if (isLockError && totalStall > 0) {
        console.warn('[fs-utils:resilientRenameSync] File lock contention exceeded budget:', {
          dest: sanitizeUserPaths(dest),
          totalStallMs: totalStall,
          errorChain: extractSanitizedCauseChain(err),
        });
      }
      throw err;
    }
  }
}

export async function sweepOrphanedSaveTmpFiles(
  saveDir: string,
  maxAgeMs = 24 * 60 * 60 * 1000,
  now: (() => number) | null | undefined = Date.now,
  customFs: typeof fs = fs
): Promise<void> {
  const nowFn = typeof now === 'function' ? now : Date.now;
  let entries: string[];
  try {
    entries = await customFs.promises.readdir(saveDir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }

  const nowMs = nowFn();
  for (const file of entries) {
    if (!file.includes('.tmp.')) continue;
    const entryPath = path.join(saveDir, file);
    try {
      const stat = await customFs.promises.stat(entryPath);
      if (stat.isFile() && nowMs - stat.mtimeMs > maxAgeMs) {
        try {
          await customFs.promises.unlink(entryPath);
        } catch (unlinkErr: any) {
          if (unlinkErr?.code !== 'ENOENT') {
            console.warn('[fs-utils:sweepOrphanedSaveTmpFiles] Failed to unlink expired temp file:', {
              path: sanitizeUserPaths(entryPath),
              error: sanitizeUserPaths(unlinkErr?.message || String(unlinkErr)),
            });
          }
        }
      }
    } catch (statErr: any) {
      // Ignore ENOENT if file was concurrently removed or renamed by active save pipeline
      if (statErr?.code !== 'ENOENT') {
        console.warn('[fs-utils:sweepOrphanedSaveTmpFiles] Failed to stat temp file entry:', {
          path: sanitizeUserPaths(entryPath),
          error: sanitizeUserPaths(statErr?.message || String(statErr)),
        });
      }
    }
  }
}
