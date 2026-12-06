import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
    SESSION_SCHEMA_VERSION,
    isActiveJournal,
    readSessionJournal,
    writeSessionJournal,
    removeSessionJournal,
    aggregateActiveGameState,
    resolveSafeSessionId,
    delay,
    SessionJournal,
    ActiveGameState
} from './playtime-session-manager/journal';
import {
    isPidAlive,
    spawnHelper,
    injectRunInBackgroundDll
} from './playtime-session-manager/injector';
import { createSerializedQueue } from './core/shared-io';
import { sanitizeUserPaths, extractSanitizedCauseChain } from '../shared/path-sanitizer';
import { ResolvedLaunchParameters } from './game-runner/types';

const SESSION_REFRESH_INTERVAL_MS = 5000;
const SESSION_ATTACH_RETRY_GRACE_MS = 15000;

export interface PlaytimeSessionManagerOptions {
    app: any;
    BrowserWindow: any;
    libraryState: any;
    refreshIntervalMs?: number;
    fs?: Pick<typeof fs, 'mkdir' | 'readdir' | 'rename'>;
    retryDelayMs?: number;
    spawnHelper?: typeof spawnHelper;
    writeSessionJournal?: typeof writeSessionJournal;
}

export interface PlaytimeSessionManager {
    initialize(): Promise<void>;
    launchTrackedGame(
        gameKey: string,
        exePath: string,
        runInBackground?: boolean,
        launchParams?: ResolvedLaunchParameters
    ): Promise<string>;
    overlayGames(games: any[]): any[];
    refreshSessions(options?: { recover?: boolean; emit?: boolean }): Promise<SessionJournal[]>;
    getRuntimeSnapshot(): { journals: SessionJournal[]; gameState: any[] };
    dispose(): void;
}

function log(message: string): void {
    console.log(`[PLAYTIME][SESSIONS] ${sanitizeUserPaths(message)}`);
}

export function createPlaytimeSessionManager({
    app,
    BrowserWindow,
    libraryState,
    refreshIntervalMs = SESSION_REFRESH_INTERVAL_MS,
    fs: fsOverride,
    retryDelayMs,
    spawnHelper: spawnHelperOverride,
    writeSessionJournal: writeSessionJournalOverride
}: PlaytimeSessionManagerOptions): PlaytimeSessionManager {
    const dbFilePath = libraryState.getDbFilePath();
    const sessionsDir = path.join(app.getPath('userData'), 'playtime-sessions');
    const helperLogPath = path.join(app.getPath('userData'), 'playtime-helper.log');
    const fsImpl = fsOverride || fs;
    const retryDelayMsImpl = typeof retryDelayMs === 'number' && retryDelayMs >= 0 ? retryDelayMs : 40;
    const spawnHelperImpl = spawnHelperOverride || spawnHelper;
    const writeSessionJournalImpl = writeSessionJournalOverride || writeSessionJournal;
    const sessionQueue = createSerializedQueue();
    let refreshTimer: NodeJS.Timeout | null = null;
    let currentJournals: SessionJournal[] = [];
    let currentGameState = new Map<string, ActiveGameState>();
    const pendingAttachRetries = new Map<string, number>();

    async function ensureSessionInfrastructure(): Promise<void> {
        await fsImpl.mkdir(sessionsDir, { recursive: true });
    }

    function getSessionJournalPath(sessionId: string): string {
        return path.join(sessionsDir, `${resolveSafeSessionId(sessionId)}.json`);
    }

    async function listSessionJournalPaths(): Promise<string[]> {
        await ensureSessionInfrastructure();
        const entries = await fsImpl.readdir(sessionsDir, { withFileTypes: true });
        return entries
            .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
            .map((entry) => path.join(sessionsDir, entry.name));
    }

    async function loadAllSessionJournals(): Promise<SessionJournal[]> {
        const journalPaths = await listSessionJournalPaths();
        const journals: SessionJournal[] = [];
        for (const filePath of journalPaths) {
            try {
                journals.push(await readSessionJournal(filePath));
            } catch (error) {
                console.error(`[PLAYTIME][SESSIONS] Failed to read session journal ${sanitizeUserPaths(filePath)}:`, {
                    errorChain: extractSanitizedCauseChain(error)
                });
            }
        }
        return journals;
    }

    async function retryRename(src: string, dest: string, maxRetries = 3): Promise<void> {
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            try {
                await fsImpl.rename(src, dest);
                return;
            } catch (err: any) {
                const isRetryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
                if (!isRetryable || attempt === maxRetries) {
                    throw err;
                }
                await delay(retryDelayMsImpl);
            }
        }
    }

    async function commitJournalToLibrary(journal: SessionJournal, reason: string): Promise<{ changed: boolean }> {
        const endedAt = journal.endedAt || journal.lastHeartbeatAt || journal.startedAt || Date.now();
        log(`committing session gameKey=${journal.gameKey} sessionId=${journal.sessionId} accruedMs=${journal.accruedMs} endedAt=${endedAt} reason=${reason}`);
        try {
            const result = await libraryState.finalizeTrackedSession(
                journal.gameKey,
                journal.accruedMs,
                endedAt,
                journal.exePath,
                journal.sessionId
            );
            if (result?.committed === true || result?.alreadyCommitted === true) {
                await removeSessionJournal(journal.filePath);
                pendingAttachRetries.delete(journal.sessionId);
                return { changed: true };
            }
            if (result?.committed === false && result?.reason === 'game-not-found') {
                try {
                    const unmatchedDir = path.resolve(sessionsDir, 'unmatched');
                    const safeSessionId = resolveSafeSessionId(journal.sessionId, journal.filePath);
                    const destPath = path.resolve(unmatchedDir, `${safeSessionId}.json`);
                    if (!destPath.startsWith(unmatchedDir + path.sep)) {
                        throw new Error(`Unsafe unmatched journal destination path for sessionId: ${safeSessionId}`);
                    }
                    await fsImpl.mkdir(unmatchedDir, { recursive: true });
                    await retryRename(journal.filePath, destPath);
                    pendingAttachRetries.delete(journal.sessionId);
                    return { changed: true };
                } catch (quarantineErr) {
                    console.error('[PLAYTIME][SESSIONS] Failed to quarantine unmatched session journal:', {
                        sessionId: journal.sessionId,
                        gameKey: sanitizeUserPaths(journal.gameKey),
                        reason,
                        errorChain: extractSanitizedCauseChain(quarantineErr)
                    });
                    return { changed: false };
                }
            }
            return { changed: false };
        } catch (error) {
            console.error('[PLAYTIME][SESSIONS] Failed to commit session journal:', {
                sessionId: journal.sessionId,
                gameKey: sanitizeUserPaths(journal.gameKey),
                reason,
                errorChain: extractSanitizedCauseChain(error)
            });
            return { changed: false };
        }
    }

    function shouldRetryAttach(sessionId: string): boolean {
        const now = Date.now();
        const lastAttempt = pendingAttachRetries.get(sessionId) || 0;
        if ((now - lastAttempt) < SESSION_ATTACH_RETRY_GRACE_MS) {
            return false;
        }
        pendingAttachRetries.set(sessionId, now);
        return true;
    }

    async function recoverJournal(journal: SessionJournal): Promise<{ changed: boolean }> {
        if (journal.status === 'pending_commit') {
            return commitJournalToLibrary(journal, 'pending-commit-finalized');
        }

        if (journal.status === 'completed') {
            await removeSessionJournal(journal.filePath);
            pendingAttachRetries.delete(journal.sessionId);
            return { changed: true };
        }

        if (journal.status === 'failed') {
            if ((journal.accruedMs || 0) > 0) {
                return commitJournalToLibrary(journal, journal.failureReason || 'failed-session-finalized');
            }
            await removeSessionJournal(journal.filePath);
            pendingAttachRetries.delete(journal.sessionId);
            return { changed: true };
        }

        const helperAlive = isPidAlive(journal.helperPid);
        const rootAlive = isPidAlive(journal.rootPid);
        if (helperAlive && isActiveJournal(journal)) {
            return { changed: false };
        }

        if (!helperAlive && rootAlive) {
            if (shouldRetryAttach(journal.sessionId)) {
                log(`helper missing for sessionId=${journal.sessionId}; spawning attach helper for rootPid=${journal.rootPid}`);
                spawnHelperImpl({ app, dbFilePath, helperLogPath, log }, 'attach', journal.filePath);
                return { changed: true };
            }
            return { changed: false };
        }

        if (!helperAlive && !rootAlive) {
            if (journal.status === 'launching' && journal.helperPid === 0 && isActiveJournal(journal)) {
                return { changed: false };
            }
            const result = await commitJournalToLibrary(journal, 'helper-and-root-missing');
            return { changed: result.changed };
        }

        return { changed: false };
    }

    function emitSessionEvents(nextGameState: Map<string, ActiveGameState>): void {
        const affectedGameKeys = new Set<string>([
            ...currentGameState.keys(),
            ...nextGameState.keys()
        ]);

        affectedGameKeys.forEach((gameKey) => {
            const previous = currentGameState.get(gameKey) || { active: false, accruedMs: 0 };
            const next = nextGameState.get(gameKey) || { active: false, accruedMs: 0 };
            if (previous.active && !next.active) {
                BrowserWindow.getAllWindows().forEach((windowRef: any) => {
                    if (!windowRef || windowRef.isDestroyed()) return;
                    windowRef.webContents.send('game-stopped', { gameKey });
                });
                return;
            }

            if (next.active && (!previous.active || previous.accruedMs !== next.accruedMs || previous.sessionIds?.length !== next.sessionIds?.length)) {
                BrowserWindow.getAllWindows().forEach((windowRef: any) => {
                    if (!windowRef || windowRef.isDestroyed()) return;
                    windowRef.webContents.send('game-playtime-updated', {
                        gameKey,
                        accruedMs: Math.max(0, next.accruedMs || 0)
                    });
                });
            }
        });
    }

    async function refreshSessions({ recover = false, emit = true } = {}): Promise<SessionJournal[]> {
        return sessionQueue(async () => {
            await ensureSessionInfrastructure();
            let journals = await loadAllSessionJournals();

            if (recover) {
                let changed = false;
                for (const journal of journals) {
                    const result = await recoverJournal(journal);
                    changed = changed || !!result.changed;
                }
                if (changed) {
                    journals = await loadAllSessionJournals();
                }
            }

            const nextGameState = aggregateActiveGameState(journals);
            if (emit) {
                emitSessionEvents(nextGameState);
            }
            currentJournals = journals;
            currentGameState = nextGameState;
            return journals;
        });
    }

    async function initialize(): Promise<void> {
        await refreshSessions({ recover: true, emit: false });
        if (!refreshTimer) {
            refreshTimer = setInterval(() => {
                refreshSessions({ recover: true, emit: true }).catch((error) => {
                    console.error('[PLAYTIME][SESSIONS] periodic refresh failed:', {
                        errorChain: extractSanitizedCauseChain(error)
                    });
                });
            }, refreshIntervalMs);
            if (typeof refreshTimer.unref === 'function') {
                refreshTimer.unref();
            }
        }
    }

    async function launchTrackedGame(
        gameKey: string,
        exePath: string,
        runInBackground = false,
        launchParams?: ResolvedLaunchParameters
    ): Promise<string> {
        if (!refreshTimer) {
            await initialize();
        }
        const sessionId = crypto.randomUUID();
        const journalPath = getSessionJournalPath(sessionId);
        const now = Date.now();
        const initialJournal: SessionJournal = {
            schemaVersion: SESSION_SCHEMA_VERSION,
            sessionId,
            gameKey,
            exePath,
            cwd: launchParams?.cwd || path.dirname(exePath),
            mode: 'launch',
            helperPid: 0,
            rootPid: 0,
            startedAt: now,
            lastHeartbeatAt: now,
            accruedMs: 0,
            status: 'launching',
            endedAt: 0,
            failureReason: '',
            filePath: journalPath,
            runner: launchParams?.runnerMode && launchParams.runnerMode !== 'native' ? launchParams.command : undefined,
            runnerArgs: launchParams?.args,
            env: launchParams?.env,
            targetPlatform: launchParams?.targetPlatform
        };

        await sessionQueue(async () => {
            await ensureSessionInfrastructure();
            await writeSessionJournalImpl(journalPath, initialJournal);
            try {
                const helperPid = spawnHelperImpl({ app, dbFilePath, helperLogPath, log }, 'launch', journalPath);
                if (helperPid > 0) {
                    await writeSessionJournalImpl(journalPath, {
                        ...initialJournal,
                        helperPid
                    });

                    if (runInBackground) {
                        injectRunInBackgroundDll({ app, log, readSessionJournal, delay }, journalPath).catch(err => {
                            console.error('[PLAYTIME][SESSIONS] Failed to inject background DLL:', {
                                sessionId,
                                errorChain: extractSanitizedCauseChain(err)
                            });
                        });
                    }
                }
            } catch (error: any) {
                await writeSessionJournalImpl(journalPath, {
                    ...initialJournal,
                    status: 'failed',
                    failureReason: String(error?.message || error || 'failed-to-spawn-helper')
                });
                throw error;
            }
        });

        await refreshSessions({ recover: false, emit: true });
        return sessionId;
    }

    function overlayGames(games: any[]): any[] {
        return games.map((game) => {
            const instanceGameIds = Array.isArray(game.instances) && game.instances.length > 0
                ? game.instances.map((instance: any) => instance.gameId)
                : [game.gameId || game.gameKey];
            const runtimes = instanceGameIds
                .map((gameId: string) => currentGameState.get(gameId))
                .filter((x: any): x is ActiveGameState => !!x);
            const accruedMs = runtimes.reduce((sum: number, runtime: ActiveGameState) => sum + Math.max(0, runtime.accruedMs || 0), 0);
            const isRunning = runtimes.some((runtime: ActiveGameState) => runtime.active);
            if (!isRunning) {
                return {
                    ...game,
                    basePlaytime: game.playtime || 0,
                    isRunning: false
                };
            }
            return {
                ...game,
                basePlaytime: game.playtime || 0,
                isRunning: true,
                playtime: (game.playtime || 0) + accruedMs
            };
        });
    }

    function getRuntimeSnapshot() {
        return {
            journals: currentJournals.map((journal) => ({ ...journal })),
            gameState: [...currentGameState.entries()].map(([gameKey, state]) => ({
                gameKey,
                ...state
            }))
        };
    }

    function dispose(): void {
        if (refreshTimer) {
            clearInterval(refreshTimer);
            refreshTimer = null;
        }
    }

    return {
        initialize,
        launchTrackedGame,
        overlayGames,
        refreshSessions,
        getRuntimeSnapshot,
        dispose
    };
}
