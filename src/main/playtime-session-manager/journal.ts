import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { writeAtomicJson } from '../core/shared-io';
import { isSafeRecordKey } from '../library-state/scanner';

export const SESSION_SCHEMA_VERSION = 1;
export const SESSION_READ_RETRY_DELAY_MS = 40;
export const SESSION_READ_RETRY_COUNT = 3;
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

export interface SessionJournal {
    schemaVersion: number;
    sessionId: string;
    gameKey: string;
    exePath: string;
    cwd: string;
    mode: 'attach' | 'launch';
    helperPid: number;
    rootPid: number;
    startedAt: number;
    lastHeartbeatAt: number;
    accruedMs: number;
    status: string;
    endedAt: number;
    failureReason: string;
    filePath: string;
    runner?: string;
    runnerArgs?: string[];
    env?: Record<string, string>;
    targetPlatform?: 'windows' | 'linux';
}

export interface ActiveGameState {
    active: boolean;
    accruedMs: number;
    sessionIds: string[];
}

function toInteger(value: any, fallback = 0): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizeSessionJournal(raw: any, filePath: string): SessionJournal {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid session journal payload: expected plain object');
    }
    const sessionId = resolveSafeSessionId(raw.sessionId, filePath);
    const startedAt = toInteger(raw.startedAt, Date.now());
    const lastHeartbeatAt = toInteger(raw.lastHeartbeatAt, startedAt);
    let targetPlatform: 'windows' | 'linux' | undefined;
    if (raw.targetPlatform === 'linux' || raw.targetPlatform === 'windows') {
        targetPlatform = raw.targetPlatform;
    }

    let safeEnv: Record<string, string> | undefined;
    if (typeof raw.env === 'object' && raw.env !== null && !Array.isArray(raw.env)) {
        safeEnv = {};
        for (const [k, v] of Object.entries(raw.env)) {
            if (isSafeRecordKey(k)) {
                safeEnv[k] = String(v);
            }
        }
    }

    return {
        schemaVersion: toInteger(raw.schemaVersion, SESSION_SCHEMA_VERSION),
        sessionId,
        gameKey: String(raw.gameKey || '').trim(),
        exePath: String(raw.exePath || '').trim(),
        cwd: String(raw.cwd || '').trim(),
        mode: raw.mode === 'attach' ? 'attach' : 'launch',
        helperPid: toInteger(raw.helperPid, 0),
        rootPid: toInteger(raw.rootPid, 0),
        startedAt,
        lastHeartbeatAt,
        accruedMs: Math.max(0, toInteger(raw.accruedMs, 0)),
        status: String(raw.status || 'launching').trim() || 'launching',
        endedAt: raw.endedAt ? toInteger(raw.endedAt, 0) : 0,
        failureReason: raw.failureReason ? String(raw.failureReason) : '',
        filePath,
        runner: raw.runner ? String(raw.runner) : undefined,
        runnerArgs: Array.isArray(raw.runnerArgs) ? raw.runnerArgs.map(String) : undefined,
        env: safeEnv,
        targetPlatform
    };
}

export const STALE_LAUNCHING_THRESHOLD_MS = 60000;
export const STALE_RUNNING_HEARTBEAT_THRESHOLD_MS = 30000;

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

export function isTransientSessionReadError(error: any): boolean {
    if (!error) return false;
    if (
        error.code === 'ENOENT' ||
        error.code === 'EBUSY' ||
        error.code === 'EPERM' ||
        error.code === 'EACCES'
    ) {
        return true;
    }
    return error instanceof SyntaxError;
}

export function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readSessionJournal(filePath: string): Promise<SessionJournal> {
    let lastError: any = null;
    for (let attempt = 0; attempt < SESSION_READ_RETRY_COUNT; attempt += 1) {
        try {
            const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
            return normalizeSessionJournal(raw, filePath);
        } catch (error: any) {
            lastError = error;
            if (!isTransientSessionReadError(error) || attempt === SESSION_READ_RETRY_COUNT - 1) {
                throw error;
            }
            await delay(SESSION_READ_RETRY_DELAY_MS);
        }
    }
    throw lastError;
}

export async function writeSessionJournal(filePath: string, journal: SessionJournal): Promise<SessionJournal> {
    const nextPayload = {
        ...journal,
        schemaVersion: SESSION_SCHEMA_VERSION
    };
    await writeAtomicJson(filePath, nextPayload);
    return normalizeSessionJournal(nextPayload, filePath);
}

export async function removeSessionJournal(filePath: string): Promise<void> {
    try {
        await fs.unlink(filePath);
    } catch (error: any) {
        if (error && error.code !== 'ENOENT') {
            throw error;
        }
    }
}

export function aggregateActiveGameState(journals: SessionJournal[], now = Date.now()): Map<string, ActiveGameState> {
    const stateByGameKey = new Map<string, ActiveGameState>();
    journals.filter((j) => isActiveJournal(j, now)).forEach((journal) => {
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
