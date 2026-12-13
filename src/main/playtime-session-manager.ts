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
import { isSafeRecordKey } from './library-state/scanner';
import { sanitizeUserPaths, extractSanitizedCauseChain } from '../shared/path-sanitizer';
import { ResolvedLaunchParameters } from './game-runner/types';

export interface SessionLaunchHookContext {
    readonly gameKey: string;
    readonly exePath: string;
    readonly launchParams: ResolvedLaunchParameters;
}

export interface SessionBeforeLaunchResult {
    readonly launchArgs?: readonly string[];
    readonly launchEnv?: Readonly<Record<string, string>>;
}

export interface SessionLifecycleHook {
    onBeforeLaunch?(
        context: SessionLaunchHookContext
    ): Promise<SessionBeforeLaunchResult | void> | SessionBeforeLaunchResult | void;
    onSessionTerminated?(context: {
        readonly gameKey: string;
        readonly sessionId?: string;
    }): Promise<void> | void;
}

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
    registerSessionLifecycleHook(hook: SessionLifecycleHook): () => void;
    isGameActive(gameKey: string): boolean;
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
    const launchingGameKeys = new Set<string>();
    const lifecycleHookEntries: Array<{ readonly hook: SessionLifecycleHook }> = [];

    function registerSessionLifecycleHook(hook: SessionLifecycleHook): () => void {
        const entry = { hook };
        lifecycleHookEntries.push(entry);
        let removed = false;
        return () => {
            if (removed) {
                return;
            }
            removed = true;
            const idx = lifecycleHookEntries.indexOf(entry);
            if (idx !== -1) {
                lifecycleHookEntries.splice(idx, 1);
            }
        };
    }

    function isGameActive(gameKey: string): boolean {
        return launchingGameKeys.has(gameKey) || Boolean(currentGameState.get(gameKey)?.active);
    }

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
        const { journals, terminatedTransitions } = await sessionQueue(async () => {
            await ensureSessionInfrastructure();
            let loadedJournals = await loadAllSessionJournals();

            if (recover) {
                let changed = false;
                for (const journal of loadedJournals) {
                    const result = await recoverJournal(journal);
                    changed = changed || !!result.changed;
                }
                if (changed) {
                    loadedJournals = await loadAllSessionJournals();
                }
            }

            const nextGameState = aggregateActiveGameState(loadedJournals);
            const transitions: Array<{ gameKey: string; sessionIds: string[] }> = [];
            for (const [gameKey, previous] of currentGameState.entries()) {
                const next = nextGameState.get(gameKey);
                if (previous.active && !next?.active) {
                    transitions.push({
                        gameKey,
                        sessionIds: Array.isArray(previous.sessionIds) ? [...previous.sessionIds] : []
                    });
                }
            }

            if (emit) {
                emitSessionEvents(nextGameState);
            }
            currentJournals = loadedJournals;
            currentGameState = nextGameState;
            return { journals: loadedJournals, terminatedTransitions: transitions };
        });

        if (terminatedTransitions.length > 0 && lifecycleHookEntries.length > 0) {
            const hooksInLifo = [...lifecycleHookEntries].reverse().map((entry) => entry.hook);
            for (const { gameKey, sessionIds } of terminatedTransitions) {
                const primarySessionId = sessionIds[0];
                const terminationContext: { readonly gameKey: string; readonly sessionId?: string } =
                    primarySessionId !== undefined
                        ? { gameKey, sessionId: primarySessionId }
                        : { gameKey };
                for (const hook of hooksInLifo) {
                    if (typeof hook.onSessionTerminated === 'function') {
                        try {
                            await hook.onSessionTerminated(terminationContext);
                        } catch (err) {
                            console.error('[PLAYTIME][SESSIONS] onSessionTerminated hook failed:', {
                                gameKey: sanitizeUserPaths(gameKey),
                                phase: 'session-terminated',
                                errorChain: extractSanitizedCauseChain(err)
                            });
                        }
                    }
                }
            }
        }

        return journals;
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
        if (launchingGameKeys.has(gameKey)) {
            throw new Error(`Launch already in progress for gameKey: ${gameKey}`);
        }
        launchingGameKeys.add(gameKey);

        const hooksSnapshot = lifecycleHookEntries.map((entry) => entry.hook);
        const completedHooks: SessionLifecycleHook[] = [];
        let sessionId: string | undefined;

        try {
            if (!refreshTimer) {
                await initialize();
            }

            const mergedArgs: string[] = [...(launchParams?.args ?? [])];
            const mergedEnv: Record<string, string> = {};
            if (launchParams?.env && typeof launchParams.env === 'object' && !Array.isArray(launchParams.env)) {
                for (const [k, v] of Object.entries(launchParams.env)) {
                    if (isSafeRecordKey(k) && isSafeRecordKey(k.trim()) && typeof v === 'string') {
                        mergedEnv[k] = v;
                    }
                }
            }

            const effectiveLaunchParams: ResolvedLaunchParameters = {
                command: launchParams?.command ?? exePath,
                args: mergedArgs,
                cwd: launchParams?.cwd || path.dirname(exePath),
                env: mergedEnv,
                runnerMode: launchParams?.runnerMode ?? 'native',
                targetPlatform:
                    launchParams?.targetPlatform ?? (process.platform === 'win32' ? 'windows' : 'linux')
            };

            try {
                for (const hook of hooksSnapshot) {
                    if (typeof hook.onBeforeLaunch === 'function') {
                        const hookResult = await hook.onBeforeLaunch({
                            gameKey,
                            exePath,
                            launchParams: {
                                ...effectiveLaunchParams,
                                args: [...effectiveLaunchParams.args],
                                env: { ...effectiveLaunchParams.env }
                            }
                        });
                        if (hookResult && typeof hookResult === 'object') {
                            if (Array.isArray(hookResult.launchArgs)) {
                                for (const arg of hookResult.launchArgs) {
                                    if (typeof arg === 'string') {
                                        effectiveLaunchParams.args.push(arg);
                                    }
                                }
                            }
                            if (
                                hookResult.launchEnv &&
                                typeof hookResult.launchEnv === 'object' &&
                                !Array.isArray(hookResult.launchEnv)
                            ) {
                                for (const [k, v] of Object.entries(hookResult.launchEnv)) {
                                    if (isSafeRecordKey(k) && isSafeRecordKey(k.trim()) && typeof v === 'string') {
                                        effectiveLaunchParams.env[k] = v;
                                    }
                                }
                            }
                        }
                    }
                    completedHooks.push(hook);
                }

                const nextSessionId = crypto.randomUUID();
                sessionId = nextSessionId;
                const journalPath = getSessionJournalPath(nextSessionId);
                const now = Date.now();
                const initialJournal: SessionJournal = {
                    schemaVersion: SESSION_SCHEMA_VERSION,
                    sessionId: nextSessionId,
                    gameKey,
                    exePath,
                    cwd: effectiveLaunchParams.cwd,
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
                    runner:
                        launchParams?.runnerMode && launchParams.runnerMode !== 'native'
                            ? launchParams.command
                            : undefined,
                    runnerArgs: [...effectiveLaunchParams.args],
                    env: { ...effectiveLaunchParams.env },
                    targetPlatform: launchParams?.targetPlatform
                };

                await sessionQueue(async () => {
                    await ensureSessionInfrastructure();
                    await writeSessionJournalImpl(journalPath, initialJournal);
                    try {
                        const helperPid = spawnHelperImpl(
                            { app, dbFilePath, helperLogPath, log },
                            'launch',
                            journalPath
                        );
                        if (helperPid > 0) {
                            await writeSessionJournalImpl(journalPath, {
                                ...initialJournal,
                                helperPid
                            });

                            if (runInBackground) {
                                injectRunInBackgroundDll(
                                    { app, log, readSessionJournal, delay },
                                    journalPath
                                ).catch((err) => {
                                    console.error('[PLAYTIME][SESSIONS] Failed to inject background DLL:', {
                                        sessionId: nextSessionId,
                                        errorChain: extractSanitizedCauseChain(err)
                                    });
                                });
                            }
                        }
                    } catch (error: any) {
                        try {
                            await writeSessionJournalImpl(journalPath, {
                                ...initialJournal,
                                status: 'failed',
                                failureReason: String(error?.message || error || 'failed-to-spawn-helper')
                            });
                        } catch {
                            // Preserve primary spawn/write failure for hook rollback
                        }
                        throw error;
                    }
                });
            } catch (launchError) {
                for (let idx = completedHooks.length - 1; idx >= 0; idx -= 1) {
                    const hook = completedHooks[idx];
                    if (typeof hook.onSessionTerminated === 'function') {
                        try {
                            await hook.onSessionTerminated(
                                sessionId !== undefined ? { gameKey, sessionId } : { gameKey }
                            );
                        } catch (err) {
                            console.error('[PLAYTIME][SESSIONS] onSessionTerminated hook failed:', {
                                gameKey: sanitizeUserPaths(gameKey),
                                phase: 'launch-rollback',
                                errorChain: extractSanitizedCauseChain(err)
                            });
                        }
                    }
                }
                throw launchError;
            }

            await refreshSessions({ recover: false, emit: true });
            return sessionId;
        } finally {
            launchingGameKeys.delete(gameKey);
        }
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
        registerSessionLifecycleHook,
        isGameActive,
        getRuntimeSnapshot,
        dispose
    };
}
