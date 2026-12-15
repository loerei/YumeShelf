import type { spawn as nodeSpawn } from 'node:child_process';
import type * as fsPromises from 'node:fs/promises';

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

export interface PlaytimeErrorLogMeta {
  readonly error?: unknown;
  readonly gameKey?: string;
  readonly sessionId?: string;
  readonly filePath?: string;
  readonly reason?: string;
  readonly phase?: 'launch-rollback' | 'session-terminated';
}

export interface PlaytimeLogger {
  info?(message: string): void;
  error?(message: string, meta?: PlaytimeErrorLogMeta): void;
}

export interface PlaytimeLaunchParameters {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  runnerMode: string;
  targetPlatform: 'windows' | 'linux';
}

export interface SessionBeforeLaunchResult {
  readonly launchArgs?: readonly string[];
  readonly launchEnv?: Readonly<Record<string, string>>;
}

export interface SessionLaunchHookContext<
  TLaunchParams extends PlaytimeLaunchParameters = PlaytimeLaunchParameters
> {
  readonly gameKey: string;
  readonly exePath: string;
  readonly launchParams: TLaunchParams;
}

export interface SessionLifecycleHook<
  TLaunchParams extends PlaytimeLaunchParameters = PlaytimeLaunchParameters
> {
  onBeforeLaunch?(
    context: SessionLaunchHookContext<TLaunchParams>
  ): Promise<SessionBeforeLaunchResult | void> | SessionBeforeLaunchResult | void;
  onSessionTerminated?(context: {
    readonly gameKey: string;
    readonly sessionId?: string;
  }): Promise<void> | void;
}

export interface FinalizeSessionResult {
  readonly committed?: boolean;
  readonly alreadyCommitted?: boolean;
  readonly reason?: string;
}

export interface ResolvePlaytimeHelperOptions {
  readonly isPackaged?: boolean;
  readonly repoRoot?: string;
  readonly resourcesPath?: string;
  readonly platform?: NodeJS.Platform;
}

export interface SpawnPlaytimeHelperOptions {
  readonly helperPath: string;
  readonly dbFilePath: string;
  readonly helperLogPath: string;
  readonly logger?: PlaytimeLogger;
  readonly spawnImpl?: typeof nodeSpawn;
}

export interface HeadlessPlaytimeSessionManagerOptions {
  readonly sessionsDir: string;
  readonly dbFilePath: string;
  readonly helperLogPath: string;
  readonly resolveHelperPath: () => string;
  readonly finalizeSession: (
    gameKey: string,
    accruedMs: number,
    endedAt: number,
    exePath: string,
    sessionId: string
  ) => Promise<FinalizeSessionResult | null | undefined>;
  readonly onGameStopped?: (payload: { readonly gameKey: string }) => void;
  readonly onPlaytimeUpdated?: (payload: {
    readonly gameKey: string;
    readonly accruedMs: number;
  }) => void;
  readonly logger?: PlaytimeLogger;
  readonly refreshIntervalMs?: number;
  readonly retryDelayMs?: number;
  readonly fs?: Pick<typeof fsPromises, 'mkdir' | 'readdir' | 'rename'>;
  readonly spawnHelper?: (
    options: {
      readonly dbFilePath: string;
      readonly helperLogPath: string;
    },
    mode: 'launch' | 'attach',
    journalPath: string
  ) => number;
  readonly writeSessionJournal?: (
    filePath: string,
    journal: SessionJournal
  ) => Promise<SessionJournal>;
}

export interface HeadlessPlaytimeRuntimeSnapshot {
  readonly journals: SessionJournal[];
  readonly gameState: Array<{ readonly gameKey: string } & ActiveGameState>;
}

export interface HeadlessPlaytimeSessionManager<
  TLaunchParams extends PlaytimeLaunchParameters = PlaytimeLaunchParameters
> {
  initialize(): Promise<void>;
  launchTrackedGame(
    gameKey: string,
    exePath: string,
    launchParams?: TLaunchParams
  ): Promise<string>;
  overlayGames<T extends Record<string, any>>(games: T[]): Array<T & {
    basePlaytime: number;
    isRunning: boolean;
    playtime?: number;
  }>;
  refreshSessions(options?: { recover?: boolean; emit?: boolean }): Promise<SessionJournal[]>;
  registerSessionLifecycleHook(hook: SessionLifecycleHook<TLaunchParams>): () => void;
  isGameActive(gameKey: string): boolean;
  getRuntimeSnapshot(): HeadlessPlaytimeRuntimeSnapshot;
  dispose(): void;
}
