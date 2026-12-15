# 01 - Extract Headless `@yumeshelf/playtime` TypeScript Package

## Epic
PRD: `playtime-helper` Workspace Package Extraction (Epic 21)

## Status
planned

## Blocked by
None - can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Scaffold `packages/yume-playtime` Workspace Package & Tooling**:
  - **Files:** **[NEW]** [`packages/yume-playtime/package.json`](file:///d:/Projects/YumeShelf/packages/yume-playtime/package.json), **[NEW]** [`packages/yume-playtime/tsup.config.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tsup.config.ts), **[NEW]** [`packages/yume-playtime/tsconfig.json`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tsconfig.json), **[NEW]** [`packages/yume-playtime/tsconfig.test.json`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tsconfig.test.json), **[MODIFY]** [`package.json`](file:///d:/Projects/YumeShelf/package.json), **[MODIFY]** [`pnpm-lock.yaml`](file:///d:/Projects/YumeShelf/pnpm-lock.yaml), **[MODIFY]** [`tsconfig.json`](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [`tsconfig.main.json`](file:///d:/Projects/YumeShelf/tsconfig.main.json), **[MODIFY]** [`vitest.config.ts`](file:///d:/Projects/YumeShelf/vitest.config.ts), **[MODIFY]** [`vite.config.ts`](file:///d:/Projects/YumeShelf/vite.config.ts), **[MODIFY]** [`packages/README.md`](file:///d:/Projects/YumeShelf/packages/README.md)
  - Match `@yumeshelf/addons` packaging conventions: `"name": "@yumeshelf/playtime"`, `"type": "module"`, `"sideEffects": false`, dual ESM/CJS via `tsup`, declarations via `tsc --emitDeclarationOnly` with `"composite": true` in `packages/yume-playtime/tsconfig.json`, explicit `"exports"` with `"types"` first (`./dist/index.d.ts`, `./dist/index.js`, `./dist/index.cjs`), `"files": ["dist"]`, zero third-party runtime dependencies.
  - Wire `"@yumeshelf/playtime": "workspace:*"` in root `package.json` `dependencies`, add `"build:playtime": "pnpm --filter @yumeshelf/playtime build"` and `"test:playtime": "pnpm --filter @yumeshelf/playtime test"` scripts, include `npm run build:playtime` in `build:main`, add `@yumeshelf/playtime` path mappings in `tsconfig.json` and `tsconfig.main.json` plus project reference `{ "path": "./packages/yume-playtime" }` in `tsconfig.main.json`, and document `@yumeshelf/playtime` in `packages/README.md`.
  - In `vitest.config.ts` (`resolve.alias`), add `'@yumeshelf/playtime': path.resolve(__dirname, 'packages/yume-playtime/src/index.ts')`.
  - In `vite.config.ts`, add `'@yumeshelf/playtime': resolve(__dirname, 'packages/yume-playtime/src/index.ts')` to `resolve.alias`, and extend `ban-engine-runtime-in-renderer` (`generateBundle`) to also reject `m.replace(/\\/g, '/').includes('packages/yume-playtime/src/')` (updating the error message to list `@yumeshelf/playtime`).
  - Run `pnpm install` to synchronize `pnpm-lock.yaml` and ensure workspace symlink `node_modules/@yumeshelf/playtime` resolves cleanly under `--frozen-lockfile`.

- [x] 2. **Implement Headless Playtime Core Primitives, Journal, Helper Paths & Process Modules**:
  - **Files:** **[NEW]** [`packages/yume-playtime/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/types.ts), **[NEW]** [`packages/yume-playtime/src/internal-io.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/internal-io.ts), **[NEW]** [`packages/yume-playtime/src/journal.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/journal.ts) (Replaces: [`src/main/playtime-session-manager/journal.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/journal.ts)), **[NEW]** [`packages/yume-playtime/src/helper-paths.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/helper-paths.ts) (Replaces: [`src/main/playtime-helper-paths.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-helper-paths.ts)), **[NEW]** [`packages/yume-playtime/src/helper-process.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/helper-process.ts) (Replaces: [`src/main/playtime-session-manager/injector.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/injector.ts))
  - Port all headless domain primitives with zero Electron imports and zero direct `console.*` calls:
    - `internal-io.ts`: self-contained `isSafeRecordKey`, `createSerializedQueue`, and `writeAtomicJson` (`await fs.mkdir(path.dirname(filePath), { recursive: true })` + sibling tmp file + `handle.sync()` + explicitly awaiting `handle.close()` before `fs.rename` + retryable `rename` on `EBUSY`/`EPERM`/`EACCES` + `if (handle) await handle.close().catch(() => {})` in `catch` before best-effort tmp unlink on failure).
    - `journal.ts`: `SESSION_SCHEMA_VERSION = 1`, `SESSION_READ_RETRY_DELAY_MS`, `SESSION_READ_RETRY_COUNT`, `STALE_LAUNCHING_THRESHOLD_MS`, `STALE_RUNNING_HEARTBEAT_THRESHOLD_MS`, `resolveSafeSessionId`, `normalizeSessionJournal`, `isActiveJournal`, `isTransientSessionReadError`, `delay`, `readSessionJournal`, `writeSessionJournal`, `removeSessionJournal`, `aggregateActiveGameState`.
    - `helper-paths.ts`: `getHelperExeName`, `getNativeHelperProjectDir(repoRoot)` (MUST return `path.join(repoRoot, 'packages', 'yume-playtime', 'native')`), `getNativeHelperReleasePath(repoRoot, platform)` (MUST return `path.join(getNativeHelperProjectDir(repoRoot), 'target', 'release', getHelperExeName(platform))`), `getPackagedHelperRelativePath(platform)` (preserving `path.join('native', 'playtime-helper', getHelperExeName(platform))`), `resolvePackagedHelperPath(resourcesPath, platform)`, `resolvePlaytimeHelperPath({ isPackaged, repoRoot, resourcesPath, platform })`, `assertPlaytimeHelperExists(helperPath)`.
    - `helper-process.ts`: `isPidAlive(pid)` and `spawnPlaytimeHelper({ helperPath, dbFilePath, helperLogPath, logger, spawnImpl }, mode, journalPath)`. `spawnPlaytimeHelper` MUST accept an optional `spawnImpl?: typeof import('node:child_process').spawn` (defaulting to `spawn`), pass `{ detached: true, stdio: 'ignore', shell: false, windowsHide: true }` to `spawnImpl`, and attach a non-crashing `child.on('error', (error) => { logger?.error?.(\`Playtime helper process error (\${journalPath}):\`, { filePath: journalPath, error }); })` listener before calling `child.unref()`.

  ```ts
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
    readonly fs?: Pick<typeof import('node:fs/promises'), 'mkdir' | 'readdir' | 'rename'>;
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
  ```

- [x] 3. **Implement Headless Session Manager & Explicit Package Barrel**:
  - **Files:** **[NEW]** [`packages/yume-playtime/src/session-manager.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/session-manager.ts) (Replaces: [`src/main/playtime-session-manager.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts)), **[NEW]** [`packages/yume-playtime/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/src/index.ts)
  - Implement `createHeadlessPlaytimeSessionManager<TLaunchParams extends PlaytimeLaunchParameters = PlaytimeLaunchParameters>(options)` preserving all Epic 16 & Epic 04.1/04.2/20 invariants (serialized `sessionQueue`, `launchingGameKeys` concurrent launch guard, FIFO `onBeforeLaunch` arg/env merge with `isSafeRecordKey`, LIFO rollback on hook/spawn failure, LIFO `onSessionTerminated` outside `sessionQueue` after `currentGameState` commit, `unmatched/` quarantine with path-containment check, attach-retry grace period, `overlayGames`, typed `getRuntimeSnapshot(): HeadlessPlaytimeRuntimeSnapshot`, `dispose`).
  - Commit `currentJournals = loadedJournals` and `currentGameState = nextGameState` inside `sessionQueue` **before** dispatching `onGameStopped` and `onPlaytimeUpdated` callbacks, and dispatch those callbacks **outside** `sessionQueue` (just like `onSessionTerminated`) wrapped in per-callback `try/catch` blocks that log via `logger?.error`:
    ```ts
    // Inside sessionQueue: compute pendingEvents (game-stopped / playtime-updated) and terminatedTransitions,
    // then commit state unconditionally before returning:
    currentJournals = loadedJournals;
    currentGameState = nextGameState;
    return { journals: loadedJournals, pendingEvents, terminatedTransitions };

    // Outside sessionQueue: invoke onGameStopped / onPlaytimeUpdated with per-callback try/catch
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
    ```
  - Track a `let disposed = false;` flag set to `true` in `dispose()`. Check `if (!disposed && !refreshTimer)` after `await refreshSessions(...)` in `initialize()` before calling `setInterval(...)`, and guard the interval callback with `if (disposed) return;`.
  - Across all error log sites in `session-manager.ts`, pass the exact message string preserving the trailing colon `:` (`` `Failed to read session journal ${filePath}:` `` alongside `{ filePath, error }`, `'Failed to quarantine unmatched session journal:'`, `'Failed to commit session journal:'`, `'onSessionTerminated hook failed:'` for both `'session-terminated'` and `'launch-rollback'`, `'periodic refresh failed:'`, and `'Session event callback failed:'`), and always pass the raw thrown `unknown` error in `meta.error` (never pre-stringified) alongside raw `gameKey`/`filePath`/`sessionId`/`reason`/`phase` in their typed `PlaytimeErrorLogMeta` fields.
  - `index.ts`: explicit named exports only (no `export *`), exporting `PlaytimeLogger`, `PlaytimeErrorLogMeta`, and all public runtime functions and types.

- [ ] 4. **Add Headless Unit Test Suite for `@yumeshelf/playtime`**:
  - **Files:** **[NEW]** [`packages/yume-playtime/tests/journal.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tests/journal.test.ts), **[NEW]** [`packages/yume-playtime/tests/helper-paths.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tests/helper-paths.test.ts), **[NEW]** [`packages/yume-playtime/tests/session-manager.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tests/session-manager.test.ts), **[NEW]** [`packages/yume-playtime/tests/exports-smoke.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-playtime/tests/exports-smoke.test.ts)
  - All three contract test files (`journal.test.ts`, `helper-paths.test.ts`, and `session-manager.test.ts`) MUST import all runtime symbols and types exclusively from the public entrypoint `../src/index.ts` (banning deep internal imports from `../src/journal.ts`, `../src/helper-paths.ts`, `../src/session-manager.ts`, `../src/internal-io.ts`, or `../src/types.ts`).
  - Verify journal normalization, prototype-pollution env filtering, staleness thresholds, transient read error classification, atomic write/read/remove, multi-OS helper path resolution (`win32`, `linux`, `darwin` packaged vs. dev), session recovery & `unmatched/` quarantine, lifecycle hooks (FIFO `onBeforeLaunch`, LIFO rollback & `onSessionTerminated` outside queue, `isGameActive`, idempotent unsubscribe), `overlayGames`, and silent default `NoOpLogger` (zero `console.log`/`console.error` calls when `logger` is omitted).
  - In `packages/yume-playtime/tests/helper-paths.test.ts`, assert exact `path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native')` and `path.join(mockRepoRoot, 'packages', 'yume-playtime', 'native', 'target', 'release', 'playtime-helper[.exe]')` outputs for `getNativeHelperProjectDir` and `getNativeHelperReleasePath`.
  - In `packages/yume-playtime/tests/session-manager.test.ts`:
    - Dispose created manager instances (`manager.dispose()`) and remove temporary session directories (`fs.rm(tempDir, { recursive: true, force: true })`) inside `afterEach` or `finally` blocks so failed assertions do not leak interval timers or temp folders in CI.
    - Assert: (a) hook failure calls `logger.error` with `{ gameKey, phase: 'launch-rollback' | 'session-terminated', error }` where `error instanceof Error` and `error.cause instanceof Error`, and (b) commit/quarantine failure calls `logger.error` with `{ sessionId, gameKey, reason, error }` preserving the raw `Error` instance.
    - Add a unit test verifying that when `onGameStopped` or `onPlaytimeUpdated` throws synchronously, `currentGameState` is still updated (`isGameActive(gameKey)` transitions to `false`), `onSessionTerminated` LIFO hooks still execute, `logger.error` receives the raw `Error`, and a subsequent `refreshSessions` does not re-emit `onGameStopped`.
    - Add a test using `node:test`'s `t.mock.timers.enable({ apis: ['setInterval'] })` and a deferred `fs.readdir` promise with a call counter that calls `dispose()` while `initialize()` is in-flight, resolves `readdir`, advances fake timers (`t.mock.timers.tick(refreshIntervalMs * 3)`), and asserts zero additional `readdir` calls occur.
    - Add a unit test (importing `spawnPlaytimeHelper` from `../src/index.ts`) using a fake `EventEmitter` child process with `unref()` via `spawnImpl` to assert: (a) `spawnImpl` receives `{ detached: true, stdio: 'ignore', shell: false, windowsHide: true }`, (b) `child.unref()` is called, and (c) emitting `'error'` on the child invokes `logger.error` with `` `Playtime helper process error (${journalPath}):` `` and `{ filePath: journalPath, error }` without throwing an unhandled error event.
    - Include zero-dependency compile-time type contract assertions verified by `pnpm --filter @yumeshelf/playtime typecheck` (`tsc --noEmit -p tsconfig.test.json`):
      - **Generic Inference Preservation:** Verify that `createHeadlessPlaytimeSessionManager<CustomLaunchParams>(...)` propagates `CustomLaunchParams` into `registerSessionLifecycleHook({ onBeforeLaunch(ctx) { ... } })` and `launchTrackedGame(gameKey, exePath, params)` without widening to `any` (e.g., `type AssertExact<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never;`).
      - **`readonly` Immutability:** Include `@ts-expect-error` assertions verifying that `PlaytimeErrorLogMeta.phase` and `HeadlessPlaytimeRuntimeSnapshot.journals` reject mutation.
      - **Invalid Option / Union Rejection:** Include `@ts-expect-error` assertions verifying that omitting required options (`sessionsDir`, `finalizeSession`) in `createHeadlessPlaytimeSessionManager(...)` and passing invalid literals (`targetPlatform: 'darwin'`, `phase: 'unknown'`) fail compilation.
  - In `packages/yume-playtime/tests/exports-smoke.test.ts`, load BOTH built entrypoints after `tsup` compilation:
    - ESM: `const esm = await import('../dist/index.js');`
    - CJS: `const cjs = createRequire(import.meta.url)('../dist/index.cjs');`
    and assert that both bundles export and execute `getHelperExeName('win32') === 'playtime-helper.exe'`, `normalizeSessionJournal({ sessionId: 'smoke-1', gameKey: 'g1', status: 'running' }, '/tmp/smoke-1.json')`, and `createHeadlessPlaytimeSessionManager(...)` (disposing the created manager in `finally`).

## Acceptance Criteria
- [x] `packages/yume-playtime` builds dual ESM (`dist/index.js`), CJS (`dist/index.cjs`), and TypeScript declarations (`dist/index.d.ts`, `"composite": true`) with zero Electron imports and zero third-party runtime dependencies.
- [x] `packages/yume-playtime/src/index.ts` uses explicit named exports and `packages/yume-playtime/package.json` declares `"sideEffects": false` and `"exports"` with `"types"` first.
- [x] `@yumeshelf/playtime` is registered in `vitest.config.ts` (`resolve.alias`), `vite.config.ts` (`resolve.alias` + `ban-engine-runtime-in-renderer`), and `pnpm-lock.yaml` (synchronized via `pnpm install` so `pnpm install --frozen-lockfile` passes).
- [ ] All Epic 16 journal durability invariants (`SESSION_SCHEMA_VERSION = 1`, `unmatched/` quarantine, retryable rename with explicit `handle.close()`), relocated helper path contracts (`packages/yume-playtime/native`), `spawnPlaytimeHelper` (`shell: false`, `windowsHide: true`, non-crashing `'error'` listener, and `spawnImpl` unit test), callback-isolation contract (`onGameStopped`/`onPlaytimeUpdated` dispatched outside `sessionQueue` after state commit with per-callback `try/catch`), idempotent in-flight `dispose()` guarantee (zero leaked `refreshTimer` intervals), typed `PlaytimeErrorLogMeta` error-chain preservation, and lifecycle hook contracts (`registerSessionLifecycleHook`, `isGameActive`) are covered by passing tests in `packages/yume-playtime/tests/`.
- [ ] `packages/yume-playtime/tests/exports-smoke.test.ts` loads both built `dist/index.js` (ESM) and `dist/index.cjs` (CJS) entrypoints and executes core exported functions with zero missing runtime imports.
- [ ] `packages/yume-playtime/tests/session-manager.test.ts` includes compile-time type contract assertions (generic `TLaunchParams` preservation, `readonly` immutability, and `@ts-expect-error` negative checks) verified by `pnpm --filter @yumeshelf/playtime typecheck`.
- [ ] Existing `src/main/` and `native/playtime-helper/` remain untouched and green in this ticket.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/playtime test && pnpm --filter @yumeshelf/playtime typecheck && pnpm run build:main && pnpm run typecheck`.

## Verification Command
```bash
pnpm --filter @yumeshelf/playtime test && pnpm --filter @yumeshelf/playtime typecheck && pnpm run build:main && pnpm run typecheck
```
