# 04 — Safe Library Path Reconfiguration (`setupLibrary`, `changeLibraryPath`, `removeLibraryPath`)

## Epic
PRD: Metadata Durability, Single-Writer Playtime & Non-Destructive Library Persistence

## Status
planned

## Blocked by
- `01` — Atomic Storage Durability (`fsync`), Rolling Backup, Corrupt Quarantine & Schema v3
- `03` — Non-Destructive Rescan (`archivedGames`), I/O Error Guard & Unicode Continuity

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Add Non-Destructive `archiveOrphans` Mode and Root-Readd Promotion to `canonicalizeStoredGames`**:
  - **Files:** **[MODIFY]** [`src/main/library-state/migrations.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.ts)
  - Extend `CanonicalizeOptions`:
  ```ts
  export interface CanonicalizeOptions {
    isBootstrapMigration?: boolean;
    purgeOrphans?: boolean;
    archiveOrphans?: boolean;
    archiveReason?: ArchivedGameReason;
  }
  ```
  - Rebuild `db.archivedGames` cleanly as a fresh `nextArchivedGames: Record<string, ArchivedGameRecord> = {}` filtered with `isSafeRecordKey` (from `./scanner`) and assign `db.archivedGames = nextArchivedGames` rather than mutating `db.archivedGames` in-place, ensuring `__proto__` keys are stripped even when `canonicalizeStoredGames` is invoked directly in tests without `migrationM2to3`.
  - **Auto-promotion of matching archived games**: Before or during Pass 1, inspect `db.archivedGames` (skipping `DANGEROUS_KEYS` via `isSafeRecordKey` imported from `./scanner`). Any archived entry whose `archiveReason` is `'library-path-removed' | 'library-path-changed' | 'library-setup-replaced'` (leaving `'missing-on-scan'` / `'manual-exe-missing'` restoration to `loadGamesForConfig`) and whose `folderPath` is now strictly subsumed by one of `subsumedRoots` (and not equal to the root itself) is promoted back into `nextGames` after validating promoted `canonicalGameKey` with `isSafeRecordKey` (matching Pass 1 in `migrations.ts:160-173`, merged non-destructively if `canonicalGameKey` already exists in `nextGames`, with `archivedAt`, `archiveReason`, and `archivedFromKey` stripped), runs the same `fallbackOldId` -> `canonicalId` category remapping (`pendingCategoryMerges` / `remappedOldIds`) as Pass 1 so `path:`-keyed games retain category assignments if re-added under a different root depth, and is removed from `db.archivedGames`.
  - **Pass 1B & merge parity**:
    - Update Pass 1B retention condition from `if (options?.purgeOrphans !== true)` to `if (options?.purgeOrphans !== true && options?.archiveOrphans !== true)` so `archiveOrphans: true` does not retain `uncontainedEntries` in `nextGames` while simultaneously archiving them into `db.archivedGames`.
    - Preserve `runnerConfig: existing.runnerConfig || record.runnerConfig` in both merge blocks in `src/main/library-state/migrations.ts` when `record` has `runnerConfig: undefined`.
  - **Non-destructive orphan archival (`options?.archiveOrphans === true`)**:
    - Move every `uncontainedEntries` record into `db.archivedGames[legacyKey]` with `archivedAt: Date.now()`, `archiveReason: options.archiveReason || 'library-path-removed'`, and `archivedFromKey: legacyKey` (merging non-destructively with any existing entry at `legacyKey` via `Math.max` for `playtime`/`lastPlayed` and preserving `customName`, `favorite`, `runnerConfig`, `es3Password`, `saveFolderOverride`).
    - Do **NOT** delete `catState.assignments[orphanId]` when archiving orphans so category assignments remain intact and automatically reattach when the library root is re-added.
    - Keep legacy `options?.purgeOrphans === true` behavior intact only when explicitly passed (with `archiveOrphans` taking precedence if both are unset/default).

- [x] 2. **Harden `changeLibraryPath`, `removeLibraryPath`, `setupLibrary`, and `addLibraryPath` in `config.ts`**:
  - **Files:** **[MODIFY]** [`src/main/library-state/config.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/config.ts), **[MODIFY]** [`src/shared/path-subsumption.ts`](file:///d:/Projects/YumeShelf/src/shared/path-subsumption.ts)
  - Import `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../../shared/path-sanitizer` and sanitize `targetPath` / `oldPath` via `sanitizeUserPaths(...)`, `configuredRoots` via `config.libraryPaths.map(sanitizeUserPaths)`, and `err` via `extractSanitizedCauseChain(err)` across all `[LIBRARY_STATE][CONFIG_MUTATION]`, `[LIBRARY_STATE][REMOVE_PATH]`, and `[LIBRARY_STATE][CHANGE_PATH]` log sites in `config.ts`.
  - Export `tokenizePathSegments` from `src/shared/path-subsumption.ts` and add a pure cross-platform helper `rewritePathPrefix(targetPath, oldRoot, newRoot, targetPlatform)` in `src/main/library-state/config.ts` using `normalizePathForPlatform`, `isSubsumedBy`, and `tokenizePathSegments` (supporting Windows, Linux, and macOS paths with zero hardcoded backslashes or drive assumptions), computing the relative segment count from `normalizePathForPlatform` and slicing original path segments so Windows/macOS `folderPath` and `exePath` retain authentic casing rather than being lowercased. When appending relative segments to `newRoot`, strip any trailing separator on `newRoot` (unless `newRoot` is a root) and join with `\` when `resolvePlatform(targetPlatform) === 'win32' && newRoot.includes('\\')` and `/` otherwise so Windows `changeLibraryPath` tests pass identically on both `windows-latest` and `ubuntu-latest`.
  - **`changeLibraryPath`**:
    - Snapshot `db.archivedGames` alongside `db.config`, `db.games`, and `catStateSnapshot` for full rollback on persistence failure.
    - When `!isDuplicateOfExisting`: before calling `canonicalizeStoredGames`, iterate `db.games` AND `db.archivedGames` (skipping `DANGEROUS_KEYS` via `isSafeRecordKey` imported from `./scanner`) and rewrite `record.folderPath` and `record.exePath` prefixes from `oldPath` to `sanitizedChosenPath` for every record whose `folderPath` is subsumed by `oldCanonical`.
    - When `isDuplicateOfExisting`: pass `{ archiveOrphans: true, archiveReason: 'library-path-changed' }` instead of `{ purgeOrphans: true }`.
  - **`removeLibraryPath`**:
    - Snapshot `db.archivedGames` alongside `db.config`, `db.games`, and `catStateSnapshot` for rollback.
    - Replace `{ purgeOrphans: true }` with `{ archiveOrphans: true, archiveReason: 'library-path-removed' }` in both the root-removal and standard-removal branches so temporarily removing a root (e.g., an unplugged external drive) never destroys game metadata or categories.
  - **`setupLibrary`**:
    - Snapshot `db.archivedGames` for rollback.
    - Pass `{ archiveOrphans: true, archiveReason: 'library-setup-replaced' }` to `canonicalizeStoredGames` so games belonging to previously configured roots are safely archived instead of silently dropped on the next scan.
  - **`addLibraryPath`**:
    - Snapshot `db.archivedGames` for rollback; when `canonicalizeStoredGames` executes with the updated `config.libraryPaths`, archived games under the newly added root automatically promote back into `db.games`.

- [x] 3. **Verify Non-Destructive Path Reconfiguration & Rollback Across Platforms**:
  - **Files:** **[MODIFY]** [`src/main/library-state/config.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/config.test.ts), **[MODIFY]** [`src/main/library-state/migrations.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.test.ts)
  - Test `changeLibraryPath` (`!isDuplicateOfExisting`) moving a root across `win32` (`C:\Games\MyGame\Game.exe` -> `D:\Archive\Games\MyGame\Game.exe` retaining authentic mixed casing rather than lowercasing), `linux` (`/mnt/old` -> `/mnt/new`), and `darwin` (`/Users/Player/Games/MyGame/Game.app/Contents/MacOS/Game` -> `/Volumes/External/Games/MyGame/Game.app/Contents/MacOS/Game`) rewrites both `record.folderPath` and `record.exePath` on **both** `db.games` and `db.archivedGames`, and preserves `playtime`, `lastPlayed`, `customName`, `favorite`, `runnerConfig`, and categories even for non-ASCII games without RJ codes.
  - Test `changeLibraryPath` when `isDuplicateOfExisting === true` (e.g., changing `/games/a` to existing `/games/b` while `db.games` contains a game under `/games/a` with `category_state.json` assignments): assert the game is removed from `db.games`, archived in `db.archivedGames` with `archiveReason: 'library-path-changed'`, and its `category_state.json` assignments remain intact.
  - Test `removeLibraryPath` moves games under the removed root into `db.archivedGames` and preserves `category_state.json` assignments; subsequently calling `addLibraryPath` with the same root restores all games and category assignments losslessly. Also update `src/main/library-state/config.test.ts:629-655` (`'successfully removes path, synchronizes libraryPath, retains aliases, and purges orphans'` -> `archives orphans` and add `expect(context.getDb().archivedGames['game-a']).toBeDefined()`).
  - Test `setupLibrary` replacing multi-root config archives games from dropped roots rather than wiping them.
  - Test persistence failure during `setupLibrary`, `addLibraryPath`, `removeLibraryPath`, and `changeLibraryPath` rolls back `db.config`, `db.games`, `db.archivedGames`, and `category_state` cleanly, and assert `console.warn` / `console.error` sanitization on `[LIBRARY_STATE][REMOVE_PATH]`, `[LIBRARY_STATE][CHANGE_PATH]`, and `[LIBRARY_STATE][CONFIG_MUTATION]` logs replaces `<USER_DIR>` segments.
  - Test `canonicalizeStoredGames` directly in `src/main/library-state/migrations.test.ts`:
    - Verify `archiveOrphans: true` excludes uncontained entries from `nextGames`, archives them into `db.archivedGames`, and retains `catState.assignments` for archived orphans (unlike `purgeOrphans: true`, which deletes them).
    - Verify auto-promotion of matching `db.archivedGames` entries back into `nextGames` when their `folderPath` is strictly subsumed by `subsumedRoots`, removing them from `db.archivedGames` and stripping `archivedAt`, `archiveReason`, and `archivedFromKey`.
    - Verify `fallbackOldId` -> `canonicalId` category remapping in `catState.assignments` when a `path:`-keyed archived game is promoted under a different root depth.
    - Verify `runnerConfig` is preserved across merges and `__proto__` / `constructor` / `prototype` keys in `db.games` and `db.archivedGames` (constructed via `JSON.parse('{"__proto__": ...}')` or `Object.defineProperty(..., '__proto__', { value: ..., enumerable: true, configurable: true, writable: true })`) are ignored/rejected without mutating `Object.prototype` (`Object.getPrototypeOf(nextGames) === Object.prototype` and `({} as any).polluted === undefined`).

## Acceptance Criteria
- [x] `changeLibraryPath` rewrites `record.folderPath` and `record.exePath` prefixes for both `db.games` and `db.archivedGames` across Windows, Linux, and macOS target platforms before canonicalization.
- [x] `removeLibraryPath`, duplicate `changeLibraryPath`, and `setupLibrary` archive uncontained games into `db.archivedGames` while keeping `category_state.json` assignments intact instead of hard-purging them.
- [x] Re-adding a previously removed library root via `addLibraryPath` automatically promotes matching `db.archivedGames` records back into `db.games` with full metadata and category continuity.
- [x] Failed writes in all four library-path mutators roll back `db.config`, `db.games`, `db.archivedGames`, and `category_state` atomically in memory.
- [x] Execute automated verification command: `npm run typecheck && npm run build:main && npx vitest run src/main/library-state/config.test.ts src/main/library-state/migrations.test.ts && npm run test:unit`.

## Verification Command
```bash
npm run typecheck && npm run build:main && npx vitest run src/main/library-state/config.test.ts src/main/library-state/migrations.test.ts && npm run test:unit
```
