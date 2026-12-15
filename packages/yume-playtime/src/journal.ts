import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { isSafeRecordKey, writeAtomicJson } from './internal-io.ts';
import type { ActiveGameState, SessionJournal } from './types.ts';

export const SESSION_SCHEMA_VERSION = 1;
export const SESSION_READ_RETRY_DELAY_MS = 40;
export const SESSION_READ_RETRY_COUNT = 3;
export const STALE_LAUNCHING_THRESHOLD_MS = 60000;
export const STALE_RUNNING_HEARTBEAT_THRESHOLD_MS = 30000;

const ACTIVE_SESSION_STATUSES = new Set(['launching', 'running', 'finalizing']);
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

export function resolveSafeSessionId(rawSessionId: unknown, fallbackFilePath = ''): string {
  const candidate = String(rawSessionId || '').trim();
  if (candidate && candidate !== '.' && candidate !== '..' && SAFE_SESSION_ID_RE.test(candidate)) {
    return candidate;
  }
  const fallback = fallbackFilePath
    ? path.basename(fallbackFilePath, path.extname(fallbackFilePath)).trim()
    : '';
  if (fallback && fallback !== '.' && fallback !== '..' && SAFE_SESSION_ID_RE.test(fallback)) {
    return fallback;
  }
  return `invalid-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

function toInteger(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizeSessionJournal(raw: unknown, filePath: string): SessionJournal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid session journal payload: expected plain object');
  }
  const record = raw as Record<string, unknown>;
  const sessionId = resolveSafeSessionId(record.sessionId, filePath);
  const startedAt = toInteger(record.startedAt, Date.now());
  const lastHeartbeatAt = toInteger(record.lastHeartbeatAt, startedAt);
  let targetPlatform: 'windows' | 'linux' | undefined;
  if (record.targetPlatform === 'linux' || record.targetPlatform === 'windows') {
    targetPlatform = record.targetPlatform;
  }

  let safeEnv: Record<string, string> | undefined;
  if (typeof record.env === 'object' && record.env !== null && !Array.isArray(record.env)) {
    safeEnv = {};
    for (const [k, v] of Object.entries(record.env as Record<string, unknown>)) {
      if (isSafeRecordKey(k)) {
        safeEnv[k] = String(v);
      }
    }
  }

  return {
    schemaVersion: toInteger(record.schemaVersion, SESSION_SCHEMA_VERSION),
    sessionId,
    gameKey: String(record.gameKey || '').trim(),
    exePath: String(record.exePath || '').trim(),
    cwd: String(record.cwd || '').trim(),
    mode: record.mode === 'attach' ? 'attach' : 'launch',
    helperPid: toInteger(record.helperPid, 0),
    rootPid: toInteger(record.rootPid, 0),
    startedAt,
    lastHeartbeatAt,
    accruedMs: Math.max(0, toInteger(record.accruedMs, 0)),
    status: String(record.status || 'launching').trim() || 'launching',
    endedAt: record.endedAt ? toInteger(record.endedAt, 0) : 0,
    failureReason: record.failureReason ? String(record.failureReason) : '',
    filePath,
    runner: record.runner ? String(record.runner) : undefined,
    runnerArgs: Array.isArray(record.runnerArgs) ? record.runnerArgs.map(String) : undefined,
    env: safeEnv,
    targetPlatform
  };
}

export function isActiveJournal(journal: SessionJournal, now = Date.now()): boolean {
  if (!ACTIVE_SESSION_STATUSES.has(journal.status)) return false;

  // A session stuck in 'launching' for > 60s without transitioning is dead/failed
  if (journal.status === 'launching') {
    const age = now - (journal.startedAt || now);
    if (age > STALE_LAUNCHING_THRESHOLD_MS) {
      return false;
    }
  }

  // A session in 'running' that has not received a heartbeat in > 30s is dead
  if (journal.status === 'running' && journal.lastHeartbeatAt) {
    const heartbeatAge = now - journal.lastHeartbeatAt;
    if (heartbeatAge > STALE_RUNNING_HEARTBEAT_THRESHOLD_MS) {
      return false;
    }
  }

  return true;
}

export function isTransientSessionReadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code === 'ENOENT' || code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return true;
  }
  return error instanceof SyntaxError;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readSessionJournal(filePath: string): Promise<SessionJournal> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < SESSION_READ_RETRY_COUNT; attempt += 1) {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
      return normalizeSessionJournal(raw, filePath);
    } catch (error: unknown) {
      lastError = error;
      if (!isTransientSessionReadError(error) || attempt === SESSION_READ_RETRY_COUNT - 1) {
        throw error;
      }
      await delay(SESSION_READ_RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

export async function writeSessionJournal(
  filePath: string,
  journal: SessionJournal
): Promise<SessionJournal> {
  const nextPayload: SessionJournal = {
    ...journal,
    schemaVersion: SESSION_SCHEMA_VERSION
  };
  await writeAtomicJson(filePath, nextPayload);
  return normalizeSessionJournal(nextPayload, filePath);
}

export async function removeSessionJournal(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

export function aggregateActiveGameState(
  journals: SessionJournal[],
  now = Date.now()
): Map<string, ActiveGameState> {
  const stateByGameKey = new Map<string, ActiveGameState>();
  journals
    .filter((j) => isActiveJournal(j, now))
    .forEach((journal) => {
      if (!journal.gameKey) return;
      const current = stateByGameKey.get(journal.gameKey) || {
        active: false,
        accruedMs: 0,
        sessionIds: []
      };
      current.active = true;
      current.accruedMs += Math.max(0, journal.accruedMs || 0);
      current.sessionIds.push(journal.sessionId);
      stateByGameKey.set(journal.gameKey, current);
    });
  return stateByGameKey;
}
