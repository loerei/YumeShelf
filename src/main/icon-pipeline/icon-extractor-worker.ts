import * as path from 'node:path';
import { extractSanitizedCauseChain, sanitizeUserPaths } from '../../shared/path-sanitizer';

export interface IconWorkerResponseMeta {
  readonly pid: number;
  readonly rawLength?: number;
  readonly durationMs: number;
  readonly error?: string;
}

export type NativeIconExtractor = (targetPath: string, size: number) => Buffer | null | undefined;

export interface IconExtractWorkerDeps {
  readonly loadExtractor?: (extPath: string) => NativeIconExtractor;
  readonly send?: (payload: {
    id: string | number;
    base64: string;
    meta: IconWorkerResponseMeta;
  }) => void;
  readonly now?: () => number;
  readonly pid?: number;
  readonly logger?: Pick<Console, 'warn' | 'error'>;
}

let cachedExtPath: string | null = null;
let cachedExtractor: NativeIconExtractor | null = null;

function defaultLoadExtractor(extPath: string): NativeIconExtractor {
  if (cachedExtPath === extPath && cachedExtractor !== null) {
    return cachedExtractor;
  }
  const loaded: unknown = require(extPath);
  if (typeof loaded !== 'function') {
    throw new Error(`Invalid extract-file-icon module at ${sanitizeUserPaths(extPath)}`);
  }
  cachedExtPath = extPath;
  cachedExtractor = loaded as NativeIconExtractor;
  return cachedExtractor;
}

function defaultSend(payload: {
  id: string | number;
  base64: string;
  meta: IconWorkerResponseMeta;
}): void {
  if (process.connected && typeof process.send === 'function') {
    try {
      process.send(payload);
    } catch {
      // Ignore IPC write failures on closing worker
    }
  }
}

export function handleIconExtractMessage(msg: unknown, deps: IconExtractWorkerDeps = {}): void {
  const loadExtractor = deps.loadExtractor ?? defaultLoadExtractor;
  const send = deps.send ?? defaultSend;
  const now = deps.now ?? (() => performance.now());
  const pid = deps.pid ?? process.pid;
  const logger = deps.logger ?? console;

  const record =
    msg !== null && typeof msg === 'object' && !Array.isArray(msg)
      ? (msg as Record<string, unknown>)
      : null;

  const hasValidId =
    record !== null &&
    ((typeof record.id === 'number' && Number.isFinite(record.id)) ||
      (typeof record.id === 'string' && record.id.length > 0));

  if (
    record === null ||
    record.type !== 'extract' ||
    !hasValidId ||
    typeof record.path !== 'string' ||
    record.path.length === 0 ||
    typeof record.extPath !== 'string' ||
    record.extPath.length === 0
  ) {
    try {
      logger.warn('[ICON-WORKER] Received invalid message format:', {
        pid,
        messageType:
          record !== null && typeof record.type === 'string'
            ? sanitizeUserPaths(record.type)
            : typeof msg,
      });
    } catch {
      // Non-blocking diagnostic sink: standalone worker has no safe-console.ts wrapper
    }
    return;
  }

  const id = record.id as string | number;
  const targetPath = record.path;
  const extPath = record.extPath;

  const startedAt = now();
  const normalizedPath = path.normalize(targetPath);

  let payload: { id: string | number; base64: string; meta: IconWorkerResponseMeta };
  try {
    const ext = loadExtractor(extPath);
    const rawBuffer = ext(normalizedPath, 256);
    const rawLength = rawBuffer ? rawBuffer.length : 0;
    const durationMs = Math.max(0, Math.round(now() - startedAt));
    payload = {
      id,
      base64: rawBuffer && rawBuffer.length > 0 ? rawBuffer.toString('base64') : '',
      meta: {
        pid,
        rawLength,
        durationMs,
      },
    };
  } catch (err: unknown) {
    const sanitizedError = sanitizeUserPaths(
      err instanceof Error ? err.stack || err.message : err
    );
    try {
      logger.error('[ICON-WORKER] Extraction failed:', {
        pid,
        requestId: id,
        errorChain: extractSanitizedCauseChain(err),
      });
    } catch {
      // Non-blocking diagnostic sink: never drop IPC error reply or crash worker on EPIPE
    }
    payload = {
      id,
      base64: '',
      meta: {
        pid,
        durationMs: Math.max(0, Math.round(now() - startedAt)),
        error: sanitizedError,
      },
    };
  }

  send(payload);
}

if (typeof require !== 'undefined' && require.main === module) {
  if (process.connected && typeof process.send === 'function') {
    try {
      process.send({ type: 'ready' });
    } catch {
      // Ignore IPC write failures on startup
    }
  }

  process.on('message', (msg: unknown) => {
    handleIconExtractMessage(msg);
  });

  process.on('uncaughtException', (err: unknown) => {
    try {
      console.error('[ICON-WORKER] UNCAUGHT EXCEPTION:', {
        pid: process.pid,
        errorChain: extractSanitizedCauseChain(err),
      });
    } catch {
      // Non-blocking diagnostic sink
    }
    process.exit(1);
  });
}
