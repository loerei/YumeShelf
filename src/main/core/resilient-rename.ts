import * as fs from 'node:fs';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';

export async function ensureWritable(
  targetPath: string,
  fsPromises: typeof fs.promises
): Promise<void> {
  try {
    const stat = await fsPromises.stat(targetPath);
    if ((stat.mode & 0o222) === 0) {
      await fsPromises.chmod(targetPath, stat.mode | 0o666);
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
  customFs: typeof fs = fs,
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
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EXDEV') {
        const stagingPath = `${dest}.tmp.${Date.now()}_${process.pid}_exdev_${Math.random().toString(36).slice(2, 8)}`;
        let handle: fs.promises.FileHandle | null = null;
        try {
          await customFs.promises.copyFile(src, stagingPath);
          await ensureWritable(stagingPath, customFs.promises);
          handle = await customFs.promises.open(stagingPath, 'r+');
          await handle.sync();
          await handle.close();
          handle = null;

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
              const subCode = (subErr as NodeJS.ErrnoException)?.code;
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
          await customFs.promises.unlink(src).catch((unlinkErr: any) => {
            if (unlinkErr?.code !== 'ENOENT') {
              console.warn('[fs-utils:resilientRename] Failed to unlink source file after EXDEV copy:', {
                src: sanitizeUserPaths(src),
                error: sanitizeUserPaths(unlinkErr?.message || String(unlinkErr)),
                code: unlinkErr?.code,
              });
            }
          });
          return;
        } catch (copyErr) {
          if (handle !== null) {
            try {
              await handle.close();
            } catch (closeErr) {
              console.warn('[fs-utils:resilientRename] Failed to close staging handle during error recovery:', {
                stagingPath: sanitizeUserPaths(stagingPath),
                error: sanitizeUserPaths((closeErr as Error)?.message || String(closeErr)),
              });
            }
          }
          await ensureWritable(stagingPath, customFs.promises);
          await customFs.promises.unlink(stagingPath).catch((unlinkErr: any) => {
            if (unlinkErr?.code !== 'ENOENT') {
              console.warn('[fs-utils:resilientRename] Failed to unlink staging temp file during error recovery:', {
                stagingPath: sanitizeUserPaths(stagingPath),
                error: sanitizeUserPaths(unlinkErr?.message || String(unlinkErr)),
              });
            }
          });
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
