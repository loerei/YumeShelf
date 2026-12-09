# 04 - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
- `01` - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility
- `03` - Shim Mirroring, Collision Guard, Companion Supervisor & Crash Recovery

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Do NOT remove or alter `game.autoTranslate` or `game.runInBackground`.

- [ ] 1. **Additive `addons` Persistence & Uninstall Reference Cleanup on `StoredGameRecord`**:
  - **Files:** **[MODIFY]** [migrations.ts](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.ts), **[MODIFY]** [loader.ts](file:///d:/Projects/YumeShelf/src/main/library-state/loader.ts), **[MODIFY]** [continuity.ts](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts), **[MODIFY]** [actions.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts), **[MODIFY]** [game.ts](file:///d:/Projects/YumeShelf/src/shared/types/game.ts)
  - Add optional `addons?: GameAddonConfig[]` (`{ id: string; enabled: boolean; config: Record<string, unknown> }`) to `StoredGameRecord` and renderer `Game` DTO.
  - Preserve and deduplicate `addons` by `id` across rescans (`loader.ts`), logical-group merges (`continuity.ts`), and migrations (`migrations.ts`).
  - Add serialized `setGameAddonConfig(gameKey, addonId, enabled, config?)` and `pruneAddonFromAllGames(addonId)` (invoked on add-on uninstall so no orphaned IDs auto-re-enable on future reinstall).
- [ ] 2. **`PlaytimeSessionManager` Lifecycle Hook & Launch-Params Merge Seam**:
  - **Files:** **[MODIFY]** [playtime-session-manager.ts](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts)
  - Add `registerSessionLifecycleHook({ onBeforeLaunch, onSessionTerminated })` and `isGameActive(gameKey: string): boolean`.
  - Execute `onBeforeLaunch` hooks in FIFO order (merging returned `extraArgs` / `extraEnv` into `ResolvedLaunchParameters` before spawning the helper/game), guard concurrent launches per `gameKey` with `inFlightLaunches`, roll back already-executed hooks on launch error, and execute `onSessionTerminated` in LIFO order on session completion.
- [ ] 3. **Persistence & Session Hook Tests**:
  - **Files:** **[NEW]** [game-addon-persistence.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/game-addon-persistence.test.ts), **[NEW]** [session-lifecycle-hook.test.ts](file:///d:/Projects/YumeShelf/tests/session-lifecycle-hook.test.js)
  - Verify `addons` preservation across rescans, `pruneAddonFromAllGames` cleanup, `autoTranslate`/`runInBackground` untouched, FIFO/LIFO hook ordering, `launchParams` merge, concurrent launch rejection, and rollback on `onBeforeLaunch` failure.

## Acceptance Criteria
- [ ] `game.addons` persists atomically, deduplicates by `id`, survives rescans, and `pruneAddonFromAllGames` strips uninstalled IDs cleanly without altering `autoTranslate` or `runInBackground`.
- [ ] `PlaytimeSessionManager` runs `onBeforeLaunch` FIFO (merging `launchArgs`/`launchEnv`), `onSessionTerminated` LIFO, and exposes `isGameActive(gameKey)`.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node`.

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node
```
