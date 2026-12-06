# 05 — Multi-Instance Action Parity, Queue Serialization & Degraded Rollback

## Epic
PRD: Metadata Durability, Single-Writer Playtime & Non-Destructive Library Persistence

## Status
planned

## Blocked by
- `01` — Atomic Storage Durability (`fsync`), Rolling Backup, Corrupt Quarantine & Schema v3

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Unify Logical-Group Resolution, Degraded Guards & Rollback Across All Game Mutators**:
  - **Files:** **[MODIFY]** [`src/main/library-state/actions.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts)
  - Extract a shared internal helper `resolveLogicalGroupKeys(games, gameKey)` (mirroring `toggleFavorite`) that validates `gameKey` (rejecting empty strings and `__proto__`/`constructor`/`prototype`), resolves `targetGameId = buildLogicalGameId({ ...targetRecord, gameKey })` (or direct `game:`/`path:` ID), and returns all safe own `matchedKeys` in `games` sharing `targetGameId`.
  - Update `renameGame(context, gameKey, newName)`:
    - Enforce `context.isDegraded?.() === true` before and after `loadDB()` (throwing `'Database is in degraded state'`).
    - Mutate `name = newName` and `customName = true` across ALL `matchedKeys` in the logical group (not just the single `games[gameKey]` instance), so launching a sibling version/copy never reverts the user's custom name.
    - Snapshot previous `{ name, customName }` per key and restore all keys if `(persistDbDirectly || saveDB)(db)` throws.
  - Update `toggleRunInBackground(context, gameKey)` and `toggleAutoTranslate(context, gameKey)`:
    - Enforce `context.isDegraded?.() === true` before and after `loadDB()`.
    - Compute the toggled boolean from the logical group (matching `toggleFavorite` semantics) and apply it to ALL `matchedKeys` in the logical group.
    - Snapshot prior values and roll back all keys if `(persistDbDirectly || saveDB)(db)` throws.
  - Update `setSaveFolderOverride(context, gameKey, folderPath)` and `addPlaytime(context, gameKey, durationMs)`:
    - Reject prototype keys (`__proto__`, `constructor`, `prototype`), ensure `resolveTargetGameKey` (if retained for `addPlaytime`) uses `Object.prototype.hasOwnProperty.call(games, gameKey)` instead of `if (games[gameKey])` and filters `isSafeRecordKey` when iterating `Object.entries(games)`, and in `setSaveFolderOverride`'s fallback `Object.entries(games)` scan to match `buildLogicalGameId`, also skip entries where `!isSafeRecordKey(internalKey)`.
    - In `addPlaytime`, sanitize `durationMs` at entry (`const safeDurationMs = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;`) and guard `record.playtime` (`(Number.isFinite(record.playtime) ? record.playtime : 0) + safeDurationMs`) so `Infinity` / `NaN` never corrupts `playtime` to `null` in JSON.
    - Enforce `context.isDegraded?.() === true` before and after `loadDB()`.
    - Snapshot prior field value (`saveFolderOverride` or `playtime`) and restore it if `(persistDbDirectly || saveDB)(db)` throws.
  - **Observability Parity Across All Mutators** (matching `setGameEs3Password` and updating pre-existing `toggleFavorite` using `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../../shared/path-sanitizer`):
    - On `context.isDegraded?.() === true` (both pre- and post-`loadDB()`), emit `console.warn('[LIBRARY_STATE][<ACTION>] Operation aborted: database is in DEGRADED state', { gameKey: sanitizeUserPaths(gameKey) })` before throwing `new Error('Database is in degraded state')`.
    - In the `catch (err)` rollback block around `(persistDbDirectly || saveDB)(db)`, emit `console.error('[LIBRARY_STATE][<ACTION>] Failed to persist mutation:', { gameKey: sanitizeUserPaths(gameKey), ...(folderPath ? { folderPath: sanitizeUserPaths(folderPath) } : {}), errorChain: extractSanitizedCauseChain(err) })` before rethrowing `err`.
    - Also update pre-existing `toggleFavorite` in `src/main/library-state/actions.ts` to replace `error: err` with `errorChain: extractSanitizedCauseChain(err)` and sanitize `gameKey` via `sanitizeUserPaths(gameKey)` in both `[LIBRARY_STATE][TOGGLE_FAVORITE]` `console.warn` and `console.error` payloads.
  - **Exact Error & Return Contract per Mutator**:
    - `context.isDegraded?.() === true`: ALL five mutators (`renameGame`, `toggleRunInBackground`, `toggleAutoTranslate`, `setSaveFolderOverride`, `addPlaytime`) throw `new Error('Database is in degraded state')` (checked before and after `loadDB()`).
    - Prototype/empty/missing keys: `setSaveFolderOverride` returns `null` (preserving existing `tests/library-state.test.js` contract); `renameGame`, `toggleRunInBackground`, `toggleAutoTranslate` return `false`; `addPlaytime` returns `undefined`.

- [ ] 2. **Wrap `toggleAutoTranslate` in `serializedQueue`**:
  - **Files:** **[MODIFY]** [`src/main/library-state/index.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts)
  - Update `createLibraryState` return object so `toggleAutoTranslate` executes inside `serializedQueue(() => toggleAutoTranslate(context, gameKey))`, closing the unserialized write race with concurrent `renameGame`, `toggleFavorite`, `finalizeTrackedSession`, and `loadGamesForConfig` calls.

- [ ] 3. **Verify Multi-Instance Propagation, Queue Serialization & Degraded/Failure Rollback**:
  - **Files:** **[NEW]** [`src/main/library-state/actions-logical-group.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-logical-group.test.ts), **[MODIFY]** [`src/main/library-state/actions-favorite.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-favorite.test.ts), **[MODIFY]** [`tests/library-state-concurrency.test.js`](file:///d:/Projects/YumeShelf/tests/library-state-concurrency.test.js)
  - Update `src/main/library-state/actions-favorite.test.ts:335-342` to assert `errorChain: expect.arrayContaining([expect.objectContaining({ message: 'Disk write failed' })])` (and `gameKey: 'inst-1', targetFavorite: true`) instead of `error: persistError`, and verify user-directory path sanitization when `gameKey` contains a user path.
  - Test `renameGame` called with Instance A's `gameKey` updates both Instance A and Instance B (sharing an RJ ID or continuity signature), so subsequently launching Instance B (`lastPlayed` switches primary record) preserves the custom name.
  - Test `toggleRunInBackground` and `toggleAutoTranslate` propagate across all instances of a logical group.
  - Test all mutators (`renameGame`, `toggleRunInBackground`, `toggleAutoTranslate`, `setSaveFolderOverride`, `addPlaytime`) reject when `isDegraded() === true`, block prototype keys, sanitize `Infinity`/`NaN` `durationMs` in `addPlaytime` (`playtime` remains finite and unchanged), and roll back in-memory `db.games` mutations when `saveDB` throws.
  - Test concurrent `toggleAutoTranslate` + `renameGame` + `toggleFavorite` through `createLibraryState` serialize cleanly without lost updates, asserting the exact final `autoTranslate`, `name`, and `favorite` values on disk (not just game count and JSON validity).

## Acceptance Criteria
- [ ] `renameGame`, `toggleRunInBackground`, and `toggleAutoTranslate` update every instance sharing `buildLogicalGameId` even when invoked with a single instance's `gameKey`.
- [ ] `renameGame`, `toggleRunInBackground`, `toggleAutoTranslate`, `setSaveFolderOverride`, and `addPlaytime` all enforce `isDegraded()` guards (throwing `'Database is in degraded state'`), handle unsafe prototype/missing keys without breaking existing return contracts (`null` for `setSaveFolderOverride`, `false` for `renameGame`/`toggleRunInBackground`/`toggleAutoTranslate`, `undefined` for `addPlaytime`), and roll back in-memory state if persistence fails.
- [ ] `toggleAutoTranslate` is serialized through `serializedQueue` in `createLibraryState`.
- [ ] Execute automated verification command: `npm run typecheck && npm run build:main && npx vitest run src/main/library-state/actions-logical-group.test.ts src/main/library-state/actions-favorite.test.ts && node --test tests/library-state-concurrency.test.js && npm run test:unit`.

## Verification Command
```bash
npm run typecheck && npm run build:main && npx vitest run src/main/library-state/actions-logical-group.test.ts src/main/library-state/actions-favorite.test.ts && node --test tests/library-state-concurrency.test.js && npm run test:unit
```
