# 01 - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` lands and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Do NOT remove or alter `game.autoTranslate` or `game.runInBackground`.

- [x] 1. **Prerequisite `@yumeshelf/addons` Toolchain, Alias & CI Wiring (`S -> B`):**
  - **Files:**
    - **[MODIFY]** [tsconfig.main.json](file:///d:/Projects/YumeShelf/tsconfig.main.json) & [test.yml](file:///d:/Projects/YumeShelf/.github/workflows/test.yml) (add `@yumeshelf/addons` `paths`/`references`, CI build/test step, and `pnpm --filter @yumeshelf/engine typecheck:tests` alongside the engine test step so CI typechecks `packages/yume-engine/tests/**/*.test.ts`)
    - **[MODIFY]** [vitest.config.ts](file:///d:/Projects/YumeShelf/vitest.config.ts) & [vite.config.ts](file:///d:/Projects/YumeShelf/vite.config.ts) (add `@yumeshelf/addons` -> `packages/yume-addons/src/index.ts` to `resolve.alias` in both configs, add `packages/yume-addons/src/` to `ban-engine-runtime-in-renderer` in `vite.config.ts`, and update its error message to mention `@yumeshelf/addons`)
  - In `@yumeshelf/engine` (`packages/yume-engine/src/rules/compatibility.ts`, `packages/yume-engine/src/rules/engine-formatter.ts`, `packages/yume-engine/src/rules/index.ts`, `packages/yume-engine/src/index.ts`, and `packages/yume-engine/tests/compatibility.test.ts`):
    - Widen `EngineCompatibilityInput` with a structural partial profile type so variant/family-only inputs typecheck without `as any` casts or dummy `GameEngineProfile` fields:
      ```ts
      export type EngineCompatibilityProfile = Pick<GameEngineProfile, 'tag'> &
        Partial<Pick<GameEngineProfile, 'family' | 'variant' | 'arch'>>;
      export type EngineCompatibilityInput =
        | EngineCompatibilityProfile
        | F95EngineTag
        | 'Unknown'
        | null
        | undefined;
      ```
    - Export `mapStoredEngineToCompatibilityInput(engine: string | null | undefined): EngineCompatibilityInput` alongside `formatEngineName`. Normalize via `const trimmed = engine?.trim();` before matching:
      - `!trimmed || trimmed === 'Unknown'` -> `null`
      - `'RPG Maker MZ'` -> `{ tag: 'RPGM', family: 'rpg-maker', variant: 'mz', arch: 'unknown' }` (and analogously `'RPG Maker MV'` -> `'mv'`, `'RPG Maker VX Ace'` -> `'vx-ace'`, `'RPG Maker VX'` -> `'vx'`, `'RPG Maker XP'` -> `'xp'`, `'RPG Maker 2000/2003'` -> `'2000-2003'`, `'RPG Maker'` -> `{ tag: 'RPGM', family: 'rpg-maker', arch: 'unknown' }`)
      - `'Adobe Flash'` -> `'Flash'`, `'HTML / WebGL'` -> `'HTML'`
      - Exact `F95EngineTag` strings (`'Unity'`, `'RPGM'`, `"Ren'Py"`, `'Wolf RPG'`, `'Unreal Engine'`, `'Godot'`, `'Flash'`, `'HTML'`, `'Java'`, `'QSP'`, `'RAGS'`, `'ADRIFT'`, `'Tads'`, `'Others'`) -> pass through as `F95EngineTag`
      - Other classified non-unknown engine labels from `formatEngineName` (e.g., `'KiriKiri'`, `'GameMaker'`, `'TyranoBuilder'`, `'Artemis'`, etc.) -> `'Others'`
    - Add unit tests in `packages/yume-engine/tests/compatibility.test.ts` (importing from `'../dist/index.js'`) verifying: (a) compile-time contract (`const partialProfile: EngineCompatibilityProfile = { tag: 'RPGM', variant: 'mz' }` typechecks without `family`/`arch`, and `// @ts-expect-error` rejects `{ family: 'rpg-maker' }` omitting `tag`), and (b) runtime/boundary cases (`'RPG Maker MZ'`, `'  RPG Maker MZ  '` -> `'exact'` against `[{ tag: 'RPGM', variants: ['mz'] }]`, `'RPG Maker'` -> `'partial-unverified'`, `'Adobe Flash'`, `'HTML / WebGL'`, `'KiriKiri'`, `'   '`, and `'  Unknown  '` -> `'incompatible'`).
- [ ] 2. **Additive `addons` Persistence & Uninstall Reference Cleanup on `StoredGameRecord`:**
  - **Files:**
    - **[MODIFY]** [migrations.ts](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.ts) (`StoredGameRecord` + `mergeCanonicalGameRecord` and the 3 inline merge sites)
    - **[MODIFY]** [continuity.ts](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts) (`normalizeGameRecord`, `buildLogicalGames`)
    - **[MODIFY]** [loader.ts](file:///d:/Projects/YumeShelf/src/main/library-state/loader.ts) (initial `scannedRecord` + post-scan `latest` re-apply)
    - **[MODIFY]** [actions.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts) (`setGameAddonConfig`, `removeGameAddonConfig`, `pruneAddonFromAllGames`, `addManualGameCore`)
    - **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts) (re-export `setGameAddonConfig`, `removeGameAddonConfig`, `pruneAddonFromAllGames` from `./actions` and expose them on `createLibraryState` wrapped in `serializedQueue`)
    - **[MODIFY]** [game.ts](file:///d:/Projects/YumeShelf/src/shared/types/game.ts) (`GameEntry.addons?: GameAddonConfig[]` and `GameEntry.engine?: string | null`)
    - **[NEW]** [actions-addons.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-addons.test.ts) (plus rescan/merge/migration assertions in [migrations.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.test.ts) / [loader.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/loader.test.ts))
  - Add optional `addons?: GameAddonConfig[]` (`{ readonly addonId: string; readonly enabled: boolean; readonly settings?: Readonly<Record<string, string | number | boolean>> }`) to `StoredGameRecord` and shared `GameEntry` DTO (`src/shared/types/game.ts`, plus `engine?: string | null`).
  - Centralize `normalizeGameAddons(raw: unknown): GameAddonConfig[] | undefined` (returning `undefined` when `!Array.isArray(raw)` or empty after filtering `typeof entry?.addonId === 'string' && entry.addonId.trim().length > 0 && isSafeRecordKey(entry.addonId) && typeof entry.enabled === 'boolean'`, and when `entry.settings` is a non-null plain object (`!Array.isArray(entry.settings)`), filtering keys with `isSafeRecordKey(k)` and retaining only `string | boolean` or finite `number` values where `Number.isFinite(v)` — dropping invalid entries non-destructively during `migrations.ts`/`continuity.ts`/`loader.ts` reads). Deduplicate and match strictly by `entry.addonId` across all `library-state` preservation sites (`migrations.ts` 4 merge sites, `continuity.ts`, `loader.ts`, `actions.ts`) with deterministic merge precedence (`existing` persisted user config wins over newly scanned `record` for matching `addonId`).
  - Expose `serializedQueue`-wrapped methods on `createLibraryState(options)` (returning the updated `GameAddonConfig[]` for the target game from `setGameAddonConfig` and `removeGameAddonConfig`, or `[]` when the last entry is removed and `games[k].addons` is deleted on disk):
    ```ts
    setGameAddonConfig: (gameKey: string, config: GameAddonConfig) =>
      serializedQueue(() => setGameAddonConfig(context, gameKey, config)),
    removeGameAddonConfig: (gameKey: string, addonId: string) =>
      serializedQueue(() => removeGameAddonConfig(context, gameKey, addonId)),
    pruneAddonFromAllGames: (addonId: string) =>
      serializedQueue(() => pruneAddonFromAllGames(context, addonId)),
    ```
  - In `actions.ts`, `setGameAddonConfig` and `removeGameAddonConfig` strictly validate `addonId` (`isSafeRecordKey(addonId) && addonId.trim().length > 0`), and `setGameAddonConfig` validates `isPlainObject(config) && typeof config.enabled === 'boolean'` and explicitly rejects any write payload where `config.settings !== undefined` is not a plain object (`typeof config.settings !== 'object' || config.settings === null || Array.isArray(config.settings)`) or contains non-finite numbers (`!Number.isFinite(v)`), disallowed keys (`!isSafeRecordKey(k)`), or non-primitive values before mutating `db.games`; both update all `resolveLogicalGroupKeys(games, gameKey)` entries with rollback on `persistFn(db)` failure (matching `toggleRunInBackground` / `toggleAutoTranslate`), and `removeGameAddonConfig` / `pruneAddonFromAllGames` delete `games[k].addons` when removing the last entry (`'addons' in db.games[gameKey] === false`). `pruneAddonFromAllGames` validates `typeof addonId === 'string' && isSafeRecordKey(addonId) && addonId.trim().length > 0`, calls `assertNotDegraded(context, 'PRUNE_ADDON_FROM_ALL_GAMES', addonId)`, strips `addonId` from both `db.games` and `db.archivedGames` (so `buildArchiveRestoreMap` cannot resurrect stale add-on configs on future rescan), skips `persistFn(db)` when `prunedCount === 0`, and snapshots/restores modified `db.games` and `db.archivedGames` entries if `persistFn(db)` throws.
  - In `loader.ts` Stage 1 post-scan `if (latest)` re-apply (`L421-439`), mirror the `es3Password` deletion guard instead of an `if (latest.addons !== undefined)`-only check, and in Stage 5 Soft-Archive merge (`L611-633`), prevent `prevArchive.addons` from leaking through when `'addons' in record === false`:
    ```ts
    // Stage 1 post-scan if (latest) re-apply:
    const latestAddons = normalizeGameAddons(latest.addons);
    if (latestAddons) {
      scannedRecord.addons = latestAddons;
    } else {
      delete scannedRecord.addons;
    }

    // Stage 5 Soft-Archive merge (mergedRecord = { ...prevArchive, ...(record as any), ... }):
    const activeRecordAddons = normalizeGameAddons((record as any).addons);
    if (activeRecordAddons) {
      mergedRecord.addons = activeRecordAddons;
    } else {
      delete mergedRecord.addons;
    }
    ```
  - In `loader.test.ts`, assert that: (a) removing/pruning `addons` from `latestDb` while a scan is in flight does not resurrect `scannedRecord.addons` during `persistPhase`, and (b) soft-archiving an active game with no `addons` over an older `prevArchive` entry that had `addons` does not resurrect `prevArchive.addons` into `db.archivedGames`.
  - In `actions-addons.test.ts`, assert `createLibraryState` serialization, rollback, `setGameAddonConfig` and `removeGameAddonConfig` returning updated `GameAddonConfig[]` (`[]` on last-entry removal), `db.games` + `db.archivedGames` pruning, `buildArchiveRestoreMap` non-resurrection, `'addons' in db.games[gameKey] === false` on last-entry removal, `normalizeGameAddons` dropping `NaN`/`Infinity`/`-Infinity` and whitespace-only `addonId: '   '` while preserving `0`/`-1`/finite floats, and rejection of `__proto__`/`constructor`/`prototype` keys, `settings: ['a']` arrays, polluted `pruneAddonFromAllGames('__proto__')`, and `NaN`/`Infinity` write payloads without invoking `persistFn`.
- [ ] 3. **`PlaytimeSessionManager` Lifecycle Hook & Launch-Params Merge Seam:**
  - **Files:**
    - **[MODIFY]** [playtime-session-manager.ts](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts)
    - **[NEW]** [addon-session-hooks.test.ts](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/addon-session-hooks.test.ts)
  - Declare and export the lifecycle hook contract in `src/main/playtime-session-manager.ts`:
    ```ts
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
      onBeforeLaunch?(context: SessionLaunchHookContext): Promise<SessionBeforeLaunchResult | void> | SessionBeforeLaunchResult | void;
      onSessionTerminated?(context: { readonly gameKey: string; readonly sessionId?: string }): Promise<void> | void;
    }
    ```
    with `registerSessionLifecycleHook(hook: SessionLifecycleHook): () => void` and `isGameActive(gameKey: string): boolean` (including `launchingGameKeys.has(gameKey)` alongside `currentGameState.get(gameKey)?.active`). Ensure `addon-session-hooks.test.ts` calls `manager.dispose()` and removes temp `userData` directories in `afterEach` hooks.
  - In `launchTrackedGame`, clone and normalize `launchParams` (`args: [...(launchParams?.args ?? [])]`, `env: { ...(launchParams?.env ?? {}) }`) on entry so `launchArgs`/`launchEnv` are always merged into `initialJournal.runnerArgs` and `initialJournal.env` (filtering merged `launchEnv` keys with `isSafeRecordKey`). Synchronously check `if (launchingGameKeys.has(gameKey)) { throw new Error(\`Launch already in progress for gameKey: ${gameKey}\`); }` and `launchingGameKeys.add(gameKey)` **before** `if (!refreshTimer) { await initialize(); }`, and keep `onBeforeLaunch` through `spawnHelper` / journal write and `await refreshSessions({ recover: false, emit: true })` **inside** the `try` block before `finally { launchingGameKeys.delete(gameKey); }` so `isGameActive(gameKey)` remains `true` continuously until `currentGameState` commits and concurrent cold-start launches reject immediately without invoking `onBeforeLaunch` twice.
  - Snapshot the registered hooks array at the start of `launchTrackedGame` and track the completed prefix `[0 .. i-1]` during `onBeforeLaunch`; if hook `i` (or `spawnHelper` / journal write) throws, invoke `onSessionTerminated` in LIFO order **only** on hooks `[0 .. i-1]`, logging any per-hook rollback error via `console.error('[PLAYTIME][SESSIONS] onSessionTerminated hook failed:', { gameKey: sanitizeUserPaths(gameKey), phase: 'launch-rollback', errorChain: extractSanitizedCauseChain(err) })` so all prior hooks still roll back without silent swallowing.
  - In `refreshSessions`, snapshot `{ gameKey, sessionIds }` termination transitions (`previous.active && !next.active`), commit `currentJournals = journals; currentGameState = nextGameState;` and emit renderer IPC inside `sessionQueue`, then `await` `[...hooks].reverse()` `onSessionTerminated` hooks in LIFO order **outside** `sessionQueue` with per-hook `try/catch` error isolation logging caught errors via `console.error('[PLAYTIME][SESSIONS] onSessionTerminated hook failed:', { gameKey: sanitizeUserPaths(gameKey), phase: 'session-terminated', errorChain: extractSanitizedCauseChain(err) })`. In `addon-session-hooks.test.ts`, prove `onSessionTerminated` runs outside `sessionQueue` by calling `manager.isGameActive(gameKey)` (asserting `false` because `currentGameState` was already committed) and `manager.refreshSessions()` inside an `onSessionTerminated` hook without deadlocking, verify `isGameActive(gameKey)` stays `true` continuously from `onBeforeLaunch` through post-`spawnHelper` `refreshSessions` commit, verify concurrent cold-start `launchTrackedGame` calls reject the second call immediately without clearing `launchingGameKeys` prematurely, verify `console.error` is called with sanitized context when an isolated `onSessionTerminated` or rollback hook throws, and verify the unsubscribe function returned by `registerSessionLifecycleHook(hook)` prevents subsequent hook invocations.

## Acceptance Criteria
- [x] `tsconfig.main.json`, `vitest.config.ts`, `vite.config.ts`, and `.github/workflows/test.yml` resolve `@yumeshelf/addons`, `ban-engine-runtime-in-renderer` blocks `packages/yume-addons/src/` imports in `src/renderer/`, and `@yumeshelf/engine` exports `EngineCompatibilityProfile` + `mapStoredEngineToCompatibilityInput` with compile-time and boundary tests passing in `packages/yume-engine/tests/compatibility.test.ts`.
- [ ] `game.addons` (`GameAddonConfig[]`) normalizes via `normalizeGameAddons` (dropping whitespace-only `addonId` and non-plain-object `settings`), persists atomically through `createLibraryState` `serializedQueue` (with `setGameAddonConfig` and `removeGameAddonConfig` returning the updated `GameAddonConfig[]`, or `[]` when the last entry is removed), deduplicates by `addonId` (with `existing` precedence and `isSafeRecordKey` guards, rejecting array `settings` and polluted `pruneAddonFromAllGames` keys), survives rescans/logical-group merges/migrations without resurrecting deleted/pruned `addons` across concurrent scan+prune (`loader.ts` Stage 1) or Stage 5 soft-archive overwrites, and `pruneAddonFromAllGames` strips uninstalled `addonId`s from both `db.games` and `db.archivedGames` (with `assertNotDegraded` and `persistFn` rollback) without altering `autoTranslate` or `runInBackground`.
- [ ] `PlaytimeSessionManager` executes `onBeforeLaunch` FIFO (merging `launchArgs`/`launchEnv` into `ResolvedLaunchParameters` with `launchingGameKeys` pre-check and `try/finally` spanning `initialize()` through post-`spawnHelper` `refreshSessions` commit, plus LIFO rollback of `[0 .. i-1]` on error), awaits `onSessionTerminated` LIFO outside `sessionQueue` after committing `currentGameState` with per-hook `console.error` sanitized logging (`sanitizeUserPaths`, `extractSanitizedCauseChain`) on rollback/termination errors (verified non-deadlocking when calling `isGameActive` / `refreshSessions` inside `onSessionTerminated`, plus hook unsubscribe), and exposes `isGameActive(gameKey)`.
- [ ] Execute automated verification command: `npm run build:main && npm run typecheck && pnpm --filter @yumeshelf/engine typecheck:tests && npm run test:engine && npm run test:unit` (Vite renderer build verification via `npm run build:vite` is deferred to Ticket 04).

## Verification Command
```bash
npm run build:main && npm run typecheck && pnpm --filter @yumeshelf/engine typecheck:tests && npm run test:engine && npm run test:unit
```
