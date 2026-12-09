# 01 - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` lands and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Do NOT remove or alter `game.autoTranslate` or `game.runInBackground`.

- [ ] 1. **Additive `addons` Persistence & Uninstall Reference Cleanup on `StoredGameRecord`**:
  - **Target Area / Seam:** `src/main/library-state/` persistence/continuity/actions and shared `Game` DTO (TBD post-!REC)
  - Add optional `addons?: GameAddonConfig[]` to `StoredGameRecord` and renderer `Game` DTO, preserving and deduplicating entries by `id` across rescans, logical-group merges, and schema migrations.
  - Expose serialized per-game config updates (`setGameAddonConfig`) and global orphan pruning (`pruneAddonFromAllGames`) invoked on add-on uninstall so uninstalled IDs never auto-re-enable on future reinstall.
- [ ] 2. **`PlaytimeSessionManager` Lifecycle Hook & Launch-Params Merge Seam**:
  - **Target Area / Seam:** `src/main/playtime-session-manager.ts` launch & termination pipeline (TBD post-!REC)
  - Add `registerSessionLifecycleHook({ onBeforeLaunch, onSessionTerminated })` and `isGameActive(gameKey)`.
  - Run `onBeforeLaunch` FIFO (merging `extraArgs`/`extraEnv` into `ResolvedLaunchParameters`, guarding concurrent launches per `gameKey`, and rolling back prior hooks on error) and `onSessionTerminated` LIFO on exit.

## Acceptance Criteria
- [ ] `game.addons` persists atomically, deduplicates by `id`, survives rescans, and `pruneAddonFromAllGames` strips uninstalled IDs cleanly without altering `autoTranslate` or `runInBackground`.
- [ ] `PlaytimeSessionManager` executes `onBeforeLaunch` FIFO (merging launch params with rollback on error), `onSessionTerminated` LIFO, and exposes `isGameActive(gameKey)`.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node
```
