import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';

export interface ResilientRenameFileHandle {
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface ResilientRenameFsPromises {
  rename(oldPath: string, newPath: string): Promise<void>;
  stat?(targetPath: string): Promise<{ mode?: number }>;
  chmod?(targetPath: string, mode: number): Promise<void>;
  copyFile?(src: string, dest: string): Promise<void>;
  open?(targetPath: string, flags: string): Promise<ResilientRenameFileHandle>;
  unlink?(targetPath: string): Promise<void>;
}

export interface ResilientRenameFs {
  readonly promises: ResilientRenameFsPromises;
}

export async function ensureWritable(
  targetPath: string,
  fsPromises: Pick<ResilientRenameFsPromises, 'stat' | 'chmod'>
): Promise<void> {
  if (typeof fsPromises.stat !== 'function' || typeof fsPromises.chmod !== 'function') {
    return;
  }
  try {
    const stat = await fsPromises.stat(targetPath);
    if (typeof stat?.mode === 'number' && (stat.mode & 0o222) === 0) {
      await fsPromises.chmod(targetPath, stat.mode | 0o200);
    }
  } catch {
    // Ignore ENOENT or stat errors; rename/unlink will handle accordingly
  }
}

export async function resilientRename(
  src: string,
  dest: string,
  maxRetries = 5,
  initialBackoffMs = 50,
  customFs: ResilientRenameFs = fs,
  jitterFn: () => number = () => Math.floor(Math.random() * 25)
): Promise<void> {
  const safeMax = Number.isFinite(maxRetries) ? Math.trunc(maxRetries) : 5;
  const boundedMaxRetries = Math.max(1, safeMax);
  const safeBackoff = Number.isFinite(initialBackoffMs) ? Math.trunc(initialBackoffMs) : 50;
  const clampedInitialDelay = Math.max(1, safeBackoff);
  let delay = clampedInitialDelay;

  for (let attempt = 1; attempt <= boundedMaxRetries; attempt++) {
    try {
      await customFs.promises.rename(src, dest);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'EXDEV') {
        if (
          typeof customFs.promises.copyFile !== 'function' ||
          typeof customFs.promises.open !== 'function'
        ) {
          throw err;
        }
        const stagingPath = `${dest}.tmp.${Date.now()}_${process.pid}_exdev_${crypto.randomBytes(6).toString('hex')}`;
        let handle: ResilientRenameFileHandle | null = null;
        try {
          await customFs.promises.copyFile(src, stagingPath);
          await ensureWritable(stagingPath, customFs.promises);
          handle = await customFs.promises.open(stagingPath, 'r+');
          await handle.sync();
          const openHandle = handle;
          handle = null;
          await openHandle.close();

          let destRenameDelay = clampedInitialDelay;
          let destRenameSuccess = false;
          let destRenameErr: unknown;

          for (let destAttempt = 1; destAttempt <= boundedMaxRetries; destAttempt++) {
            try {
              await customFs.promises.rename(stagingPath, dest);
              destRenameSuccess = true;
              break;
            } catch (subErr: unknown) {
              destRenameErr = subErr;
              const subCode = (subErr as NodeJS.ErrnoException | null)?.code;
              if (subCode === 'EPERM') {
                await ensureWritable(dest, customFs.promises);
              }
              const isLock = subCode === 'EBUSY' || subCode === 'EPERM' || subCode === 'EACCES';
              if (isLock && destAttempt < boundedMaxRetries) {
                const jitter = jitterFn();
                await new Promise((res) => setTimeout(res, destRenameDelay + jitter));
                destRenameDelay *= 2;
                continue;
              }
              break;
            }
          }

          if (!destRenameSuccess) {
            throw destRenameErr;
          }

          await ensureWritable(src, customFs.promises);
          if (typeof customFs.promises.unlink === 'function') {
            try {
              await customFs.promises.unlink(src);
            } catch (unlinkErr: unknown) {
              const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
              if (unlinkCode !== 'ENOENT') {
                console.warn('[fs-utils:resilientRename] Failed to unlink source file after EXDEV copy:', {
                  src: sanitizeUserPaths(src),
                  errorChain: extractSanitizedCauseChain(unlinkErr),
                  code: unlinkCode,
                });
              }
            }
          }
          return;
        } catch (copyErr: unknown) {
          if (handle !== null) {
            const openHandle = handle;
            handle = null;
            try {
              await openHandle.close();
            } catch (closeErr: unknown) {
              console.warn('[fs-utils:resilientRename] Failed to close staging handle during error recovery:', {
                stagingPath: sanitizeUserPaths(stagingPath),
                errorChain: extractSanitizedCauseChain(closeErr),
              });
            }
          }
          await ensureWritable(stagingPath, customFs.promises);
          if (typeof customFs.promises.unlink === 'function') {
            try {
              await customFs.promises.unlink(stagingPath);
            } catch (unlinkErr: unknown) {
              const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
              if (unlinkCode !== 'ENOENT') {
                console.warn('[fs-utils:resilientRename] Failed to unlink staging temp file during error recovery:', {
                  stagingPath: sanitizeUserPaths(stagingPath),
                  errorChain: extractSanitizedCauseChain(unlinkErr),
                });
              }
            }
          }
          throw copyErr;
        }
      }

      if (code === 'EPERM') {
        await ensureWritable(dest, customFs.promises);
      }
      const isLockError = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (isLockError && attempt < boundedMaxRetries) {
        const jitter = jitterFn();
        await new Promise((res) => setTimeout(res, delay + jitter));
        delay *= 2;
        continue;
      }
      throw err;
    }
  }
}
