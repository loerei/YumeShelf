import * as path from 'node:path';
import type * as fs from 'node:fs/promises';
import {
  createHeadlessPlaytimeSessionManager,
  type PlaytimeErrorLogMeta,
  type PlaytimeLogger,
  type SessionBeforeLaunchResult,
  type SessionJournal,
  type SessionLaunchHookContext as HeadlessSessionLaunchHookContext,
  type SessionLifecycleHook as HeadlessSessionLifecycleHook
} from '@yumeshelf/playtime';
import { resolvePlaytimeHelperPath } from './playtime-helper-paths';
import { sanitizeUserPaths, extractSanitizedCauseChain } from '../shared/path-sanitizer';
import type { ResolvedLaunchParameters } from './game-runner/types';

export type SessionLaunchHookContext = HeadlessSessionLaunchHookContext<ResolvedLaunchParameters>;
export type { SessionBeforeLaunchResult };
export type SessionLifecycleHook = HeadlessSessionLifecycleHook<ResolvedLaunchParameters>;

export interface SpawnHelperOptions {
  app: any;
  dbFilePath: string;
  helperLogPath: string;
  log?: ((msg: string) => void) | null;
}

export interface PlaytimeSessionManagerOptions {
  app: any;
  BrowserWindow: any;
  libraryState: any;
  sessionsDir?: string;
  helperLogPath?: string;
  refreshIntervalMs?: number;
  fs?: Pick<typeof fs, 'mkdir' | 'readdir' | 'rename'>;
  retryDelayMs?: number;
  spawnHelper?: (options: SpawnHelperOptions, mode: string, journalPath: string) => number;
  writeSessionJournal?: (filePath: string, journal: SessionJournal) => Promise<SessionJournal>;
}

export interface PlaytimeSessionManager {
  initialize(): Promise<void>;
  launchTrackedGame(
    gameKey: string,
    exePath: string,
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

function createElectronPlaytimeLogger(): PlaytimeLogger {
  return {
    info(message: string): void {
      log(message);
    },
    error(message: string, meta?: PlaytimeErrorLogMeta): void {
      const payload: Record<string, unknown> = {};
      if (meta?.sessionId !== undefined) {
        payload.sessionId = sanitizeUserPaths(meta.sessionId);
      }
      if (meta?.gameKey !== undefined) {
        payload.gameKey = sanitizeUserPaths(meta.gameKey);
      }
      if (meta?.reason !== undefined) {
        payload.reason = sanitizeUserPaths(meta.reason);
      }
      if (meta?.phase !== undefined) {
        payload.phase = meta.phase;
      }
      if (meta?.error !== undefined) {
        payload.errorChain = extractSanitizedCauseChain(meta.error);
      }
      console.error(`[PLAYTIME][SESSIONS] ${sanitizeUserPaths(message)}`, payload);
    }
  };
}

export function createPlaytimeSessionManager({
  app,
  BrowserWindow,
  libraryState,
  sessionsDir: sessionsDirOverride,
  helperLogPath: helperLogPathOverride,
  refreshIntervalMs,
  fs: fsOverride,
  retryDelayMs,
  spawnHelper: spawnHelperOverride,
  writeSessionJournal: writeSessionJournalOverride
}: PlaytimeSessionManagerOptions): PlaytimeSessionManager {
  const dbFilePath = libraryState.getDbFilePath();
  const userDataDir = app.getPath('userData');
  const sessionsDir = sessionsDirOverride ?? path.join(userDataDir, 'playtime-sessions');
  const helperLogPath = helperLogPathOverride ?? path.join(userDataDir, 'playtime-helper.log');

  return createHeadlessPlaytimeSessionManager<ResolvedLaunchParameters>({
    sessionsDir,
    dbFilePath,
    helperLogPath,
    resolveHelperPath: () => resolvePlaytimeHelperPath({ app }),
    finalizeSession: (gameKey, accruedMs, endedAt, exePath, sessionId) =>
      libraryState.finalizeTrackedSession(gameKey, accruedMs, endedAt, exePath, sessionId),
    onGameStopped: ({ gameKey }) => {
      BrowserWindow.getAllWindows().forEach((windowRef: any) => {
        if (!windowRef || windowRef.isDestroyed()) return;
        windowRef.webContents.send('game-stopped', { gameKey });
      });
    },
    onPlaytimeUpdated: ({ gameKey, accruedMs }) => {
      BrowserWindow.getAllWindows().forEach((windowRef: any) => {
        if (!windowRef || windowRef.isDestroyed()) return;
        windowRef.webContents.send('game-playtime-updated', { gameKey, accruedMs });
      });
    },
    logger: createElectronPlaytimeLogger(),
    refreshIntervalMs,
    retryDelayMs,
    fs: fsOverride,
    spawnHelper: spawnHelperOverride
      ? ({ dbFilePath: dbPath, helperLogPath: logPath }, mode, journalPath) =>
          spawnHelperOverride({ app, dbFilePath: dbPath, helperLogPath: logPath, log }, mode, journalPath)
      : undefined,
    writeSessionJournal: writeSessionJournalOverride
  });
}
