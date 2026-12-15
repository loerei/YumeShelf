import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RETRYABLE_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

export function isSafeRecordKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_RECORD_KEYS.has(key);
}

export function createSerializedQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let pending = Promise.resolve();

  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      pending = pending
        .then(async () => {
          try {
            const result = await task();
            resolve(result);
          } catch (err) {
            reject(err);
          }
        })
        .catch(() => {
          // Guaranteed error isolation for subsequent tasks
        });
    });
  };
}

export interface AtomicJsonWriteOptions {
  readonly retryCount?: number;
  readonly retryDelayMs?: number;
}

export async function writeAtomicJson(
  filePath: string,
  data: unknown,
  options?: AtomicJsonWriteOptions
): Promise<void> {
  const json = JSON.stringify(data, null, 2);
  await fs.mkdir(path.dirname(filePath), { recursive: true });

  const highEntropy = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${highEntropy}`;

  const retryCount = options?.retryCount ?? 3;
  const retryDelayMs = options?.retryDelayMs ?? 40;

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'w');
    await handle.writeFile(json, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;

    let attempt = 0;
    while (true) {
      try {
        await fs.rename(tmpPath, filePath);
        break;
      } catch (err: unknown) {
        attempt += 1;
        const code = typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
        if (RETRYABLE_RENAME_CODES.has(code) && attempt <= retryCount) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }
        throw err;
      }
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Best-effort cleanup; preserve primary error
    }
    throw error;
  }
}
