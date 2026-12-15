import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createSerializedQueue, isSafeRecordKey } from './internal-io.js';
import {
  SESSION_SCHEMA_VERSION,
  aggregateActiveGameState,
  delay,
  isActiveJournal,
  readSessionJournal,
  removeSessionJournal,
  resolveSafeSessionId,
  writeSessionJournal
} from './journal.js';
import { isPidAlive, spawnPlaytimeHelper } from './helper-process.js';
import type {
  ActiveGameState,
  HeadlessPlaytimeRuntimeSnapshot,
  HeadlessPlaytimeSessionManager,
  HeadlessPlaytimeSessionManagerOptions,
  PlaytimeLaunchParameters,
  SessionJournal,
  SessionLifecycleHook
} from './types.js';

const SESSION_REFRESH_INTERVAL_MS = 5000;
const SESSION_ATTACH_RETRY_GRACE_MS = 15000;

type PendingSessionEvent =
  | { readonly type: 'stopped'; readonly gameKey: string }
  | { readonly type: 'updated'; readonly gameKey: string; readonly accruedMs: number };

export function createHeadlessPlaytimeSessionManager<
  TLaunchParams extends PlaytimeLaunchParameters = PlaytimeLaunchParameters
>({
  sessionsDir,
  dbFilePath,
  helperLogPath,
  resolveHelperPath,
  finalizeSession,
  onGameStopped,
  onPlaytimeUpdated,
  logger,
  refreshIntervalMs = SESSION_REFRESH_INTERVAL_MS,
  retryDelayMs,
  fs: fsOverride,
  spawnHelper: spawnHelperOverride,
  writeSessionJournal: writeSessionJournalOverride
}: HeadlessPlaytimeSessionManagerOptions): HeadlessPlaytimeSessionManager<TLaunchParams> {
  const fsImpl = fsOverride || fs;
  const retryDelayMsImpl = typeof retryDelayMs === 'number' && retryDelayMs >= 0 ? retryDelayMs : 40;
  const writeSessionJournalImpl = writeSessionJournalOverride || writeSessionJournal;
  const sessionQueue = createSerializedQueue();

  let refreshTimer: NodeJS.Timeout | null = null;
  let disposed = false;
  let currentJournals: SessionJournal[] = [];
  let currentGameState = new Map<string, ActiveGameState>();
  const pendingAttachRetries = new Map<string, number>();
  const launchingGameKeys = new Set<string>();
  const lifecycleHookEntries: Array<{ readonly hook: SessionLifecycleHook<TLaunchParams> }> = [];

  function invokeSpawnHelper(mode: 'launch' | 'attach', journalPath: string): number {
    if (spawnHelperOverride) {
      return spawnHelperOverride({ dbFilePath, helperLogPath }, mode, journalPath);
    }
    return spawnPlaytimeHelper(
      {
        helperPath: resolveHelperPath(),
        dbFilePath,
        helperLogPath,
        logger
      },
      mode,
      journalPath
    );
  }

  function registerSessionLifecycleHook(hook: SessionLifecycleHook<TLaunchParams>): () => void {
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
        logger?.error?.(`Failed to read session journal ${filePath}:`, {
          filePath,
          error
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
      } catch (err: unknown) {
        const code = typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
        const isRetryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
        if (!isRetryable || attempt === maxRetries) {
          throw err;
        }
        await delay(retryDelayMsImpl);
      }
    }
  }

  async function commitJournalToLibrary(
    journal: SessionJournal,
    reason: string
  ): Promise<{ changed: boolean }> {
    const endedAt = journal.endedAt || journal.lastHeartbeatAt || journal.startedAt || Date.now();
    logger?.info?.(
      `committing session gameKey=${journal.gameKey} sessionId=${journal.sessionId} accruedMs=${journal.accruedMs} endedAt=${endedAt} reason=${reason}`
    );
    try {
      const result = await finalizeSession(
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
          logger?.error?.('Failed to quarantine unmatched session journal:', {
            sessionId: journal.sessionId,
            gameKey: journal.gameKey,
            reason,
            error: quarantineErr
          });
          return { changed: false };
        }
      }
      return { changed: false };
    } catch (error) {
      logger?.error?.('Failed to commit session journal:', {
        sessionId: journal.sessionId,
        gameKey: journal.gameKey,
        reason,
        error
      });
      return { changed: false };
    }
  }

  function shouldRetryAttach(sessionId: string): boolean {
    const now = Date.now();
    const lastAttempt = pendingAttachRetries.get(sessionId) || 0;
    if (now - lastAttempt < SESSION_ATTACH_RETRY_GRACE_MS) {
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
        logger?.info?.(
          `helper missing for sessionId=${journal.sessionId}; spawning attach helper for rootPid=${journal.rootPid}`
        );
        invokeSpawnHelper('attach', journal.filePath);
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

  function collectSessionEvents(nextGameState: Map<string, ActiveGameState>): PendingSessionEvent[] {
    const events: PendingSessionEvent[] = [];
    const affectedGameKeys = new Set<string>([
      ...currentGameState.keys(),
      ...nextGameState.keys()
    ]);

    affectedGameKeys.forEach((gameKey) => {
      const previous = currentGameState.get(gameKey) || { active: false, accruedMs: 0, sessionIds: [] };
      const next = nextGameState.get(gameKey) || { active: false, accruedMs: 0, sessionIds: [] };
      if (previous.active && !next.active) {
        events.push({ type: 'stopped', gameKey });
        return;
      }

      if (
        next.active &&
        (!previous.active ||
          previous.accruedMs !== next.accruedMs ||
          previous.sessionIds.length !== next.sessionIds.length)
      ) {
        events.push({
          type: 'updated',
          gameKey,
          accruedMs: Math.max(0, next.accruedMs || 0)
        });
      }
    });

    return events;
  }

  async function refreshSessions({ recover = false, emit = true } = {}): Promise<SessionJournal[]> {
    const { journals, pendingEvents, terminatedTransitions } = await sessionQueue(async () => {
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

      const events = emit ? collectSessionEvents(nextGameState) : [];
      currentJournals = loadedJournals;
      currentGameState = nextGameState;
      return {
        journals: loadedJournals,
        pendingEvents: events,
        terminatedTransitions: transitions
      };
    });

    for (const event of pendingEvents) {
      try {
        if (event.type === 'stopped') {
          onGameStopped?.({ gameKey: event.gameKey });
        } else {
          onPlaytimeUpdated?.({ gameKey: event.gameKey, accruedMs: event.accruedMs });
        }
      } catch (error) {
        logger?.error?.('Session event callback failed:', {
          gameKey: event.gameKey,
          error
        });
      }
    }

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
              logger?.error?.('onSessionTerminated hook failed:', {
                gameKey,
                phase: 'session-terminated',
                error: err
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
    if (!disposed && !refreshTimer) {
      refreshTimer = setInterval(() => {
        if (disposed) {
          return;
        }
        refreshSessions({ recover: true, emit: true }).catch((error) => {
          logger?.error?.('periodic refresh failed:', {
            error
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
    launchParams?: TLaunchParams
  ): Promise<string> {
    if (launchingGameKeys.has(gameKey)) {
      throw new Error(`Launch already in progress for gameKey: ${gameKey}`);
    }
    launchingGameKeys.add(gameKey);

    const hooksSnapshot = lifecycleHookEntries.map((entry) => entry.hook);
    const completedHooks: SessionLifecycleHook<TLaunchParams>[] = [];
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

      const effectiveLaunchParams = {
        ...(launchParams ?? {}),
        command: launchParams?.command ?? exePath,
        args: mergedArgs,
        cwd: launchParams?.cwd || path.dirname(exePath),
        env: mergedEnv,
        runnerMode: launchParams?.runnerMode ?? 'native',
        targetPlatform:
          launchParams?.targetPlatform ?? (process.platform === 'win32' ? 'windows' : 'linux')
      } as TLaunchParams;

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
            const helperPid = invokeSpawnHelper('launch', journalPath);
            if (helperPid > 0) {
              await writeSessionJournalImpl(journalPath, {
                ...initialJournal,
                helperPid
              });
            }
          } catch (error: unknown) {
            try {
              const message =
                error instanceof Error
                  ? error.message
                  : String(error || 'failed-to-spawn-helper');
              await writeSessionJournalImpl(journalPath, {
                ...initialJournal,
                status: 'failed',
                failureReason: message || 'failed-to-spawn-helper'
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
              logger?.error?.('onSessionTerminated hook failed:', {
                gameKey,
                phase: 'launch-rollback',
                error: err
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

  function overlayGames<T extends Record<string, any>>(games: T[]) {
    return games.map((game) => {
      const instanceGameIds: string[] =
        Array.isArray(game.instances) && game.instances.length > 0
          ? game.instances.map((instance: { gameId: string }) => instance.gameId)
          : [game.gameId || game.gameKey];
      const runtimes = instanceGameIds
        .map((gameId) => currentGameState.get(gameId))
        .filter((x): x is ActiveGameState => !!x);
      const accruedMs = runtimes.reduce(
        (sum, runtime) => sum + Math.max(0, runtime.accruedMs || 0),
        0
      );
      const isRunning = runtimes.some((runtime) => runtime.active);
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

  function getRuntimeSnapshot(): HeadlessPlaytimeRuntimeSnapshot {
    return {
      journals: currentJournals.map((journal) => ({ ...journal })),
      gameState: [...currentGameState.entries()].map(([gameKey, state]) => ({
        gameKey,
        ...state
      }))
    };
  }

  function dispose(): void {
    disposed = true;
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
