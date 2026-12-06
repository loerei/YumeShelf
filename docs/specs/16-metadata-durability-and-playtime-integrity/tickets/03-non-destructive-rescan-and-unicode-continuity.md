# 03 — Non-Destructive Rescan (`archivedGames`), I/O Error Guard & Unicode Continuity

## Epic
PRD: Metadata Durability, Single-Writer Playtime & Non-Destructive Library Persistence

## Status
planned

## Blocked by
- `01` — Atomic Storage Durability (`fsync`), Rolling Backup, Corrupt Quarantine & Schema v3

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Surface Directory Scan I/O Errors Explicitly in `scanner.ts`**:
  - **Files:** **[MODIFY]** [`src/main/library-state/scanner.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts), **[MODIFY]** [`src/main/library-state/index.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts)
  - Add and export `DetailedScanResult` and `collectGameCandidatesDetailed(fs, libraryPath, currentPath, depth, maxDepth, targetPlatform)`:
  ```ts
  export interface DetailedScanResult {
      candidates: CandidateGame[];
      hadRootError: boolean;
      unreadableDirs: string[];
  }
  ```
  - When `fs.readdir(currentPath, { withFileTypes: true })` throws (e.g., `EACCES`, `EBUSY`, `EIO`, `ENOENT`), record `currentPath` in `unreadableDirs` and set `hadRootError = true` when `depth === 0` (or `currentPath` matches `libraryPath`) instead of silently returning an undistinguishable empty list.
  - Propagate `unreadableDirs: nestedUnreadableDirs` recursively upward across every return branch in `collectGameCandidatesDetailed` (Case A, Case B, Case C, and the empty fallback), not only when `nestedCandidates` is empty, so an unreadable subdirectory is never dropped when a sibling or parent candidate is returned.
  - Reuse `DANGEROUS_KEYS` and `isSafeRecordKey` exported from `src/main/library-state/scanner.ts` (added in Ticket `01`).
  - Keep existing `collectGameCandidates(...)` as a thin wrapper returning `(await collectGameCandidatesDetailed(...)).candidates` so all existing callers and unit tests stay green.

- [ ] 2. **Upgrade Continuity Normalization to Unicode NFC (`\p{L}\p{N}`)**:
  - **Files:** **[MODIFY]** [`src/main/library-state/continuity.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts)
  - Update `normalizeComparableText(value)` to preserve non-ASCII Unicode letters and numbers (Japanese, Vietnamese, Chinese, Korean, Cyrillic, etc.) in canonical NFC form:
  ```ts
  export function normalizeComparableText(value: any): string {
      return String(value || '')
          .normalize('NFC')
          .toLowerCase()
          .replace(/\[[^\]]*\]/g, ' ')
          .replace(/\b(rj\d{6,8}|\d{6,8})\b/gi, ' ')
          .replace(/\bv?\d+(?:\.\d+)+(?:\s*[a-z]+)?\b/gi, ' ')
          .replace(/[_-]+/g, ' ')
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim()
          .replace(/\s+/g, ' ');
  }
  ```
  - Update `buildContinuitySignature(record)`: for folder names containing non-ASCII Unicode characters (`/\P{ASCII}/u.test(normalizedFolderName)`), allow minimum length `>= 2` (covering short CJK titles like `魔法` or `勇者`) while keeping minimum length `>= 4` for pure-ASCII folder names and `>= 2` for non-ASCII exe stems (`>= 3` for pure-ASCII exe stems).
  - Export a helper `buildArchiveRestoreMap({ candidates, archivedGames, targetPlatform }): Map<string, { archiveKey: string; record: ArchivedGameRecord }>` keyed by `normalizePathForComparison(candidate.folderPath, targetPlatform)` matching unmatched candidates against `db.archivedGames` by normalized `folderPath` or unique `buildContinuitySignature` (exact `gameKey` matching is handled in `loader.ts` where `owningLibPath` is available). Mirror `buildMoveMigrationMap` by indexing `archivedGames` into `Map` structures (normalized `folderPath`, exact key, and `buildContinuitySignature`) so lookup stays $O(M + C)$. Guard `if (!isPlainObject(archivedGames)) return new Map();` before `Object.entries(archivedGames)`, use `import type { ArchivedGameRecord } from './migrations'` (avoiding a runtime circular dependency), and skip `DANGEROUS_KEYS` (`isSafeRecordKey`) when iterating `Object.entries(archivedGames)`.

- [ ] 3. **Implement Permanent Soft-Archive, Auto-Restore, I/O Protection & Field Parity in `loader.ts`**:
  - **Files:** **[MODIFY]** [`src/main/library-state/loader.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/loader.ts)
  - Use `collectGameCandidatesDetailed` for each path in `activePaths`, collecting `erroredRoots: string[]` (where `hadRootError === true`) and `unreadableDirs: string[]`. When `scanResult.hadRootError || scanResult.unreadableDirs.length > 0`, emit `console.warn('[LOADER][SCAN_IO_ERROR] Directory scan encountered unreadable paths; retaining existing records under affected directories:', { libraryPath: sanitizeUserPaths(libPath), hadRootError: scanResult.hadRootError, unreadableDirs: scanResult.unreadableDirs.map(sanitizeUserPaths) })`.
  - Track `statFailedFolderPaths: Set<string>` (keyed with `normalizePathForPlatform(candidate.folderPath, resolvedPlatform)` matching `existingFolderPaths` and `normRecordFolder` so Linux case-distinct paths remain distinct) for candidates whose `fs.stat` fails transiently during scan so their existing records are retained instead of archived, and sanitize `folderPath` and `err` in `[LOADER][STAT_FAIL]`:
    ```ts
    console.warn('[LOADER][STAT_FAIL] Failed to stat candidate folder:', {
        folderPath: sanitizeUserPaths(candidate.folderPath),
        errorChain: extractSanitizedCauseChain(err)
    });
    ```
  - Pre-filter out candidates that already match `storedGames` (by canonical `gameKey`, `storedGamesByFolderPath`, or `moveMigrationMap`) *before* passing the remaining unmatched candidates to `buildArchiveRestoreMap({ candidates: unmatchedCandidates, archivedGames, targetPlatform })`.
  - During pre-scan record lookup for each candidate, resolve `existingRecord` using own-property checks (`Object.prototype.hasOwnProperty.call(...)`) so folder names like `toString`, `valueOf`, or `hasOwnProperty` do not collide with `Object.prototype.*`, and capture `sourceGameKey` / `restoredFromArchiveKey` in priority order:
    1. `Object.prototype.hasOwnProperty.call(storedGames, gameKey) ? storedGames[gameKey] : undefined` (`sourceGameKey = gameKey`)
    2. `storedGamesByFolderPath.get(folderPathKey)` (`sourceGameKey = matched.gameKey`)
    3. `moveMigrationMap.get(folderPathKey)` (`sourceGameKey = matched.gameKey`)
    4. `archivedGames` match via exact own-property `Object.prototype.hasOwnProperty.call(archivedGames, gameKey)`, normalized `folderPath`, or `archiveRestoreMap` (`restoredFromArchiveKey = matchedArchiveKey`)
  - Preserve `runnerConfig` (alongside `playtime`, `lastPlayed`, `name`, `customName`, `favorite`, `runInBackground`, `autoTranslate`, `dateAdded`, `saveFolderOverride`, `es3Password`) in BOTH candidate construction AND `persistPhase` concurrent-mutation merge, and explicitly strip archive-only fields (`archivedAt`, `archiveReason`, `archivedFromKey`) when restoring an `ArchivedGameRecord` into `nextGames` so `db.games` records remain clean `StoredGameRecord` entries.
  - Inside `persistPhase`:
    - Read `const latestArchivedGames = isPlainObject(latestDb.archivedGames) ? latestDb.archivedGames : {};`, seed `nextArchivedGames` by filtering own keys with `isSafeRecordKey` / `DANGEROUS_KEYS` (instead of `{ ...latestArchivedGames }`), and resolve concurrent mutations via own-property checks so mutations made during an in-flight scan on moved, case-changed, or concurrently finalized archived games are never dropped:
      ```ts
      const latest = (Object.prototype.hasOwnProperty.call(latestStoredGames, gameKey) ? latestStoredGames[gameKey] : undefined)
          ?? (sourceGameKey && Object.prototype.hasOwnProperty.call(latestStoredGames, sourceGameKey) ? latestStoredGames[sourceGameKey] : undefined)
          ?? (restoredFromArchiveKey && Object.prototype.hasOwnProperty.call(latestArchivedGames, restoredFromArchiveKey) ? latestArchivedGames[restoredFromArchiveKey] : undefined);
      ```
    - Retain untouched in `nextGames` every safe-key (`isSafeRecordKey`) record from `latestStoredGames` where `!consumedSourceKeys.has(storedKey)` and whose `folderPath` is subsumed by an `erroredRoot` (`isSubsumedBy(record.folderPath, root, resolvedPlatform)`), overlaps bidirectionally with an `unreadableDir` (`isSubsumedBy(record.folderPath, dir, resolvedPlatform) || isSubsumedBy(dir, record.folderPath, resolvedPlatform)`), or matches `statFailedFolderPaths` (guarding this retention sweep with `if (erroredRoots.length > 0 || unreadableDirs.length > 0 || statFailedFolderPaths.size > 0)` so healthy scans skip the extra `Object.entries(latestStoredGames)` pass). Add `consumedSourceKeys.add(storedGameKey)` when Stage 2 retains a record under `inactivePaths` (`nextGames[storedGameKey] = record`), and add `consumedSourceKeys.add(storedKey)` when Stage 4 (`Active Paths Manual Game Retention Sweep`) retains/re-keys a manual record into `nextGames[canonicalGameKey]` (`nextGames[canonicalGameKey] = manualRecord; consumedSourceKeys.add(storedKey); existingFolderPaths.add(normRecordFolder);`) so re-keyed manual games (`storedKey !== canonicalGameKey`) are never falsely archived as `'manual-exe-missing'`.
    - For every remaining safe-key (`isSafeRecordKey`) record in `latestStoredGames` under a healthy active root that is NOT present in `nextGames` and was NOT migrated into `nextGames` (i.e., its key was not consumed as a `sourceGameKey`): move it into `nextArchivedGames[storedKey]` with `archivedAt: Date.now()`, `archiveReason: record.manual === true ? 'manual-exe-missing' : 'missing-on-scan'`, and `archivedFromKey: storedKey` (merging non-destructively with any pre-existing archive entry via `Math.max` for `playtime`/`lastPlayed` and preserving `customName`/`favorite`/`runnerConfig`/`es3Password`/`saveFolderOverride`).
    - Delete any `restoredFromArchiveKey` (and any archive entry whose normalized `folderPath` is in `existingFolderPaths`—with `existingFolderPaths` built or updated *after* the `erroredRoots` / `unreadableDirs` / `statFailedFolderPaths` retention sweep so retained records under unreadable directories also prune stale archive duplicates—or whose `archiveKey` is in `nextGames` via `Object.prototype.hasOwnProperty.call(nextGames, archiveKey)`) from `nextArchivedGames` in $O(M)$.
    - Log a concise summary `[LOADER][ARCHIVE_SYNC]` when `archivedCount > 0 || restoredCount > 0` (with counts and `archiveReason` breakdown, avoiding per-game log spam), and in `[LOADER][PERSIST_FAIL]` sanitize `context.dbFilePath` via `sanitizeUserPaths` and `err` via `extractSanitizedCauseChain(err)`.
    - Update the remaining primary-path warning sites inside `loadGamesForConfig` to sanitize `folderPath`/`exePath` via `sanitizeUserPaths` and wrap `err` with `extractSanitizedCauseChain(err)`:
      ```ts
      // [LOADER][CATEGORY_LOAD_FAIL] (both degraded and active paths)
      console.warn('[LOADER][CATEGORY_LOAD_FAIL] Failed to load category state during library scan:', {
          errorChain: extractSanitizedCauseChain(err)
      });

      // [LOADER][TITLE_RESOLVE]
      console.warn('[LOADER][TITLE_RESOLVE] Failed to resolve title for game:', {
          exePath: sanitizeUserPaths(candidate.exePath),
          folderPath: sanitizeUserPaths(candidate.folderPath),
          errorChain: extractSanitizedCauseChain(err)
      });

      // [LOADER][ENGINE_INSPECT]
      console.warn('[LOADER][ENGINE_INSPECT] Failed to inspect executable for engine profile:', {
          exePath: sanitizeUserPaths(candidate.exePath),
          errorChain: extractSanitizedCauseChain(err)
      });

      // [LOADER][DIR_SIZE]
      console.warn('[LOADER][DIR_SIZE] Failed to calculate directory size:', {
          folderPath: sanitizeUserPaths(candidate.folderPath),
          errorChain: extractSanitizedCauseChain(err)
      });
      ```
    - Snapshot `latestDb.archivedGames` alongside `latestDb.games` and `latestDb.config`; persist atomically and roll back all three on write error.
    - Return ONLY active `nextGames` as `LogicalGame[]` (`archivedGames` remain hidden from the active UI grid).

- [ ] 4. **Verify Non-Destructive Rescan, I/O Error Guards, Unicode Continuity & `runnerConfig` Parity**:
  - **Files:** **[MODIFY]** [`src/main/library-state/scanner.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.test.ts), **[MODIFY]** [`src/main/library-state/loader.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/loader.test.ts)
  - Test active root `readdir` failure (`EACCES`/`EBUSY`/`EIO`): `hadRootError === true` and `loadGamesForConfig` retains ALL existing `db.games` under that root untouched (zero archival, zero data loss).
  - Test nested directory `readdir` failure (including a wrapper subdirectory `Game/bin` holding `Game.exe` failing with `EACCES`, asserting `Game` is retained in `db.games` rather than archived) and transient candidate `stat` failure: affected games stay intact in `db.games`, and `[LOADER][STAT_FAIL]` replaces `<USER_DIR>` segments in `folderPath` and includes non-empty `errorChain`.
  - Test `[LOADER][CATEGORY_LOAD_FAIL]`, `[LOADER][TITLE_RESOLVE]`, `[LOADER][ENGINE_INSPECT]`, and `[LOADER][DIR_SIZE]` warning logs in `src/main/library-state/loader.test.ts` replace `<USER_DIR>` segments and emit `errorChain` without raw `Error` objects.
  - Test Defender `.exe` quarantine / folder removal / `maxDepth` reduction: missing game disappears from returned `LogicalGame[]`, moves to `db.archivedGames` with all metadata intact; restoring the `.exe` or raising `maxDepth` on a subsequent scan restores full `playtime`, `lastPlayed`, `customName`, `favorite`, `es3Password`, `saveFolderOverride`, and `runnerConfig` and removes the entry from `db.archivedGames`. Also test that when Copy A is active in `db.games` and Copy B (sharing the same `buildContinuitySignature`) is in `db.archivedGames` and reappears at a renamed path, Copy B still restores from `db.archivedGames`.
  - Test Japanese, Vietnamese, and Chinese folder renames/version updates without RJ codes (e.g., `魔法少女 v1.0` -> `魔法少女 v1.1`, `Trò Chơi Việt v1.0` -> `Trò Chơi Việt v2.0`) both within a single scan (`moveMigrationMap`) and across two scans (archived -> restored).
  - Test Unicode NFD-vs-NFC equivalence and length-threshold boundaries in `src/main/library-state/loader.test.ts`:
    - Stored record with `folderName: 'Trò Chơi Việt'.normalize('NFD')` (and `'ゲーム'.normalize('NFD')`) matches a rescanned candidate with `.normalize('NFC')` (and vice versa) via `normalizeComparableText` / `buildContinuitySignature` / `buildArchiveRestoreMap`.
    - Non-ASCII 2-char folder (`'魔法'`, length 2) produces a non-null `buildContinuitySignature` and restores metadata, whereas 1-char non-ASCII (`'魔'`, length 1) and 3-char pure-ASCII (`'Abc'`, length 3) return `null` and do not false-match.
  - Test adversarial prototype-pollution keys and own-property pre-scan lookup in `src/main/library-state/loader.test.ts`: verify `__proto__`, `constructor`, and `prototype` keys in `db.games` and `db.archivedGames` (constructed via `JSON.parse('{"__proto__": ...}')` or `Object.defineProperty(..., '__proto__', { value: ..., enumerable: true, configurable: true, writable: true })`) are skipped without mutating `Object.prototype` (`Object.getPrototypeOf(nextGames) === Object.prototype` and `({} as any).polluted === undefined`), and verify that a `manual: true` game stored under a legacy/non-canonical `storedKey` (`storedKey !== canonicalGameKey`) is retained in `db.games[canonicalGameKey]` without being duplicated/archived into `db.archivedGames`, and that a game folder named `toString` restores cleanly from `storedGamesByFolderPath` / `archivedGames`.
  - Test concurrent `renameGame` / `finalizeTrackedSession` during an in-flight scan for a case-changed or moved folder preserves the concurrent mutation via `sourceGameKey`, and test that playtime/lastPlayed committed to `db.archivedGames` during an in-flight `loadGamesForConfig` scan is preserved when the game is restored into `db.games` (with archive-only fields stripped).
  - Test Snapshot-and-Rollback for `archivedGames` in `src/main/library-state/loader.test.ts` (extending `src/main/library-state/loader.test.ts:918-953`): when `loadGamesForConfig` archives a missing game or restores an archived game during `persistPhase` and `persistDbDirectly` / `saveDB` throws (e.g. `EACCES`), assert `dbInstance.games`, `dbInstance.config`, and `dbInstance.archivedGames` are all restored to their exact pre-`persistPhase` snapshots.
  - Test negative continuity ambiguity in `src/main/library-state/loader.test.ts`: confirm `buildArchiveRestoreMap` does not false-match when two `db.archivedGames` entries share an identical `buildContinuitySignature`.
  - Test `runnerConfig` survives repeated `loadGamesForConfig` rescans and archive/restore cycles.

## Acceptance Criteria
- [ ] A `readdir` I/O failure on an active library root or subfolder never prunes or archives stored games under that directory.
- [ ] Games absent from a healthy active scan (quarantined `.exe`, mid-update folder, lowered `maxDepth`, missing manual `.exe`) are soft-archived into `db.archivedGames`, hidden from the active grid, and automatically restored with 100% of their metadata when they reappear.
- [ ] `normalizeComparableText` and `buildContinuitySignature` preserve Unicode NFC letters/numbers so Japanese/Vietnamese/CJK folder renames match cleanly without RJ codes.
- [ ] Concurrent mutations during an in-flight scan are merged using `sourceGameKey` (covering moved and case-changed folders), pre-scan lookups use own-property checks (`toString`-safe), Stage 2/Stage 4 retention sweeps record `consumedSourceKeys`, and `runnerConfig` is preserved across all rescans.
- [ ] Execute automated verification command: `npm run typecheck && npm run build:main && npx vitest run src/main/library-state/scanner.test.ts src/main/library-state/loader.test.ts && node --test tests/library-state.test.js`.

## Verification Command
```bash
npm run typecheck && npm run build:main && npx vitest run src/main/library-state/scanner.test.ts src/main/library-state/loader.test.ts && node --test tests/library-state.test.js
```
