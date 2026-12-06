# PRD: Metadata Durability, Single-Writer Playtime & Non-Destructive Library Persistence

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `2fd82adedde12798bf9721827e844a163c43b790`

## Problem Statement

An audit of YumeShelf's local persistence, library scanner, playtime tracking, and library path management identified seven data-loss ("nuke") vectors where user-owned game metadata (`playtime`, `lastPlayed`, `name` / `customName`, `favorite`, `runInBackground`, `autoTranslate`, `saveFolderOverride`, `es3Password`, `runnerConfig`, and category assignments) can be permanently wiped or silently clobbered during normal operation or app updates:

1. **Destructive rescan pruning & ASCII-only continuity**: `loadGamesForConfig` rebuilds `db.games` from scratch on every scan and overwrites `latestDb.games = nextGames`. Because `collectGameCandidates` swallows `fs.readdir` errors as `[]` and `loadGamesForConfig` treats any root passing `existsSync` as active, a transient I/O error on a library root wipes every game under that root. Similarly, Defender quarantining an `.exe`, a game folder being mid-update/renamed, or lowering `maxDepth` permanently deletes the record. `normalizeComparableText` strips all non-ASCII characters (`[^a-z0-9]+`), breaking move continuity for Japanese, Vietnamese, Chinese, and Korean game folders without RJ/6-8 digit codes.
2. **Unsynchronized cross-process read-modify-write race**: Electron serializes writes via an in-process JS queue, while the detached Rust `playtime-helper` directly reads, mutates, and renames `library_db.json` with zero cross-process locking and zero `EBUSY`/`EPERM` retry on Windows. Concurrent writes from either side silently overwrite the other's updates.
3. **Silent playtime drop on `gameKey` drift & double-count window during NSIS updates**: Rust `update_db_finalize` requires an exact `gameKey` match; Electron's `finalizeTrackedSession` lacks `exePath`/case-insensitive/archive fallbacks, yet `finalizeStaleJournal` unconditionally deletes the journal file even when no game was updated. Furthermore, NSIS `customInit` executes `taskkill /F /IM playtime-helper.exe`, which can terminate the helper between `update_db_finalize` and writing `journal.status = "completed"`, causing next-boot recovery to double-count the session.
4. **Missing `fsync`, no rolling backup/quarantine, and transient `ENOENT` reset**: `writeAtomicJson` renames temp files without `handle.sync()` (`fsync`). Neither `library_db.json` nor `category_state.json` maintains a rolling `.bak` backup or quarantines corrupt files, and a transient `ENOENT` in `loadDB()` clears `isDegradedState` and returns an empty DB that subsequent writes can persist.
5. **Library path reconfiguration traps**: `changeLibraryPath` rewrites `folderAliases` but does not rewrite `record.folderPath`/`exePath`; `removeLibraryPath` and duplicate `changeLibraryPath` pass `{ purgeOrphans: true }`, permanently deleting game metadata and categories; `setupLibrary` replaces `libraryPaths` with a single root, causing games from other roots to be wiped on the next scan.
6. **Single-instance mutations on multi-instance logical games**: `renameGame`, `toggleRunInBackground`, and `toggleAutoTranslate` mutate only a single `games[gameKey]` entry instead of all instances sharing `buildLogicalGameId`, so playing another version/copy reverts the custom name. `toggleAutoTranslate` is also missing from `serializedQueue`, and several mutators lack `isDegraded()` guards and in-memory rollback on write failure.
7. **In-flight scan merge gaps & stripped `runnerConfig`**: `loader.ts` `persistPhase` merges concurrent mutations only by exact case-sensitive `latestStoredGames[gameKey]` (missing moved or case-changed keys) and constructs records with a field allowlist that omits `runnerConfig`.

## Solution

Harden YumeShelf's persistence and playtime architecture around four invariants:

1. **Crash-safe storage durability & schema v3**: Add `fsync` (`handle.sync()`) before atomic rename in `writeAtomicJson`, maintain atomic rolling `.bak` backups with automatic corrupt-file quarantine and `.bak` recovery for `library_db.json` and `category_state.json`, guard against transient `ENOENT` resets after a database has been loaded, and introduce `schemaVersion: 3` (`archivedGames` + bounded `committedSessionIds`).
2. **Single-writer playtime journal protocol**: Make Electron's `libraryState` serialized queue the sole writer to `library_db.json`. Rust `playtime-helper` writes only its own per-session journal (`status: "pending_commit"`, monotonic elapsed duration, `EBUSY`/`EPERM` rename retry) and exits. Electron commits pending and stale journals idempotently using `committedSessionIds`, resolves games across exact key, normalized key, `exePath`, `folderPath`, `logicalGameId`, and `archivedGames`, and removes a journal only after confirmed persistence.
3. **Permanent soft-archive on rescan & path changes**: Never hard-delete game metadata on missed scans or library path changes. Distinguish `readdir` I/O failures from genuinely empty directories, archive missing/uncontained games into `db.archivedGames` (hidden from the active UI grid, preserving category assignments by `gameId`), upgrade continuity matching to Unicode NFC (`\p{L}\p{N}`), and automatically restore full metadata whenever a game or library root reappears.
4. **Logical-group action parity & complete field preservation**: Propagate `renameGame`, `toggleRunInBackground`, and `toggleAutoTranslate` across all instances of a logical game, enforce `isDegraded()` guards, queue serialization, and rollback on all mutators, preserve `runnerConfig` across scans, and merge concurrent mutations by `sourceGameKey` in `loader.ts`.

## User Stories

1. As a player, I want my playtime, last-played timestamp, custom names, favorites, and overrides to survive temporary drive disconnects, antivirus quarantines, game folder updates (including Japanese/Vietnamese titles), and `maxDepth` adjustments without being wiped.
2. As a player, I want closing a game while renaming, favoriting, scanning, or updating YumeShelf to never lose or double-count playtime or overwrite other metadata changes.
3. As a player, I want moving, temporarily removing, or re-adding a library folder to retain my game history and categories so everything restores automatically when the folder returns.
4. As a player with multiple versions of the same game, I want renaming or toggling settings on the game to stick regardless of which copy I launch next.

## Implementation Decisions

- **Schema v3 Envelope (`src/main/library-state/migrations.ts`)**:
  - Bump `CURRENT_SCHEMA_VERSION = 3` and register `migrationM2to3`.
  - Add `archivedGames: Record<string, ArchivedGameRecord>` where `ArchivedGameRecord` extends `StoredGameRecord` with `archivedAt: number`, `archiveReason: 'missing-on-scan' | 'library-path-removed' | 'library-path-changed' | 'library-setup-replaced' | 'manual-exe-missing'`, and `archivedFromKey: string`.
  - Add `committedSessionIds: string[]` capped to `MAX_COMMITTED_SESSION_IDS = 200` (FIFO ring buffer).
  - Update `migrationM0to1` reserved top-level key guard to exclude `archivedGames` and `committedSessionIds`.
- **Atomic File Durability (`src/main/core/shared-io.ts`, `src/main/library-state/index.ts`, `src/main/category-state/index.ts`)**:
  - `writeAtomicJson` opens a sibling temp file handle via `fs.open(tmpPath, 'w')`, writes UTF-8 JSON, invokes `handle.sync()`, closes the handle in `finally`, and renames with retry backoff on `EBUSY`/`EPERM`/`EACCES` (retaining `AtomicFsAdapter` fallback compatibility for virtual test mocks).
  - After a successful primary write, write an atomic rolling sibling backup (`${filePath}.bak`).
  - `readJsonWithBackupRecovery<T>` centralizes resilient JSON loading, `.corrupt.<timestamp>` quarantine, `.bak` recovery, and post-load `ENOENT` protection for both `library_db.json` and `category_state.json`; callers enter `isDegradedState = true` only if `.bak` recovery also fails (or if `library_db.json` has a future `schemaVersion`).
- **Single-Writer Playtime Protocol (`native/playtime-helper/src/main.rs`, `src/main/playtime-session-manager*`, `src/main/library-state/actions.ts`)**:
  - Remove `update_db_finalize` from `native/playtime-helper/src/main.rs`; keep `--db` CLI flag accepted as optional/no-op for backward CLI compatibility.
  - Measure session duration in Rust via monotonic `std::time::Instant` while keeping wall-clock epoch ms for `startedAt`/`lastHeartbeatAt`/`endedAt`.
  - Add Windows/POSIX transient rename retry (`EBUSY` / `PermissionDenied` / `ERROR_SHARING_VIOLATION` / `ERROR_LOCK_VIOLATION`) to Rust `write_atomic_impl`.
  - On game exit, Rust writes `status: "pending_commit"` to the session journal and exits.
  - Electron `playtime-session-manager` serializes `refreshSessions` calls, commits `pending_commit` / stale / failed-with-accrued journals via `libraryState.finalizeTrackedSession(..., sessionId)`, and deletes a journal only after `{ committed: true }` or `{ alreadyCommitted: true }`. Unmatched journals are moved to `playtime-sessions/unmatched/` instead of silently deleted.
- **Non-Destructive Rescan & Path Reconfiguration (`scanner.ts`, `continuity.ts`, `loader.ts`, `config.ts`, `migrations.ts`)**:
  - `collectGameCandidatesDetailed` returns `{ candidates, hadRootError, unreadableDirs }` while `collectGameCandidates` stays backward-compatible.
  - `normalizeComparableText` uses `.normalize('NFC').toLowerCase()` and `/[^\p{L}\p{N}]+/gu`; `buildContinuitySignature` accepts non-ASCII folder names of length `>= 2` and pure-ASCII names of length `>= 4`.
  - `loader.ts` protects games under `erroredRoots` / `unreadableDirs`, archives absent games into `db.archivedGames`, auto-restores matching records from `db.archivedGames`, preserves `runnerConfig`, and merges concurrent mutations using `latestStoredGames[gameKey] ?? latestStoredGames[sourceGameKey]`.
  - `canonicalizeStoredGames` supports `{ archiveOrphans?: boolean; archiveReason?: ArchivedGameRecord['archiveReason'] }`, preserving `category_state.json` assignments on archive and auto-promoting matching `archivedGames` back into `db.games` when a root is re-added.
  - `changeLibraryPath` rewrites `folderPath`/`exePath` prefixes on `db.games` and `db.archivedGames` before canonicalization.
- **Cross-Platform Standards (`AGENTS.md`)**:
  - All path comparisons, prefix rewrites, and archive key resolutions accept injectable `targetPlatform?: PlatformInput` and work 100% in-memory via `normalizePathForPlatform` / `isSubsumedBy` without hardcoded Windows backslash or drive-letter assumptions.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, IPC channel names, renderer UI/UX, and unmentioned storage contracts default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**:
  - `CURRENT_SCHEMA_VERSION` increments from `2` to `3` with additive fields `archivedGames` and `committedSessionIds` (migrated automatically on boot).
  - Rust `playtime-helper` no longer writes directly to `library_db.json`; it emits `status: "pending_commit"` in the session journal for Electron to commit.
  - Games disappearing from an active library scan or excluded by `removeLibraryPath` / `setupLibrary` / duplicate `changeLibraryPath` are soft-archived in `db.archivedGames` (still hidden from the active library grid) instead of permanently purged; their category assignments in `category_state.json` are retained for automatic restoration.
  - `renameGame`, `toggleRunInBackground`, and `toggleAutoTranslate` propagate across all instances sharing `buildLogicalGameId` (matching `toggleFavorite`), reject writes when degraded, and roll back in-memory mutations on persistence error.
  - `normalizeComparableText` preserves Unicode letters/digits (`\p{L}\p{N}`) in NFC form instead of stripping non-ASCII characters.

## Testing Decisions

- Keep all tests 100% in-memory or isolated temp-dir testable on both Windows and Linux CI (`npm run test:vitest`, `npm run test:node`, `cargo test --manifest-path native/playtime-helper/Cargo.toml`).
- Run `npm run test:unit` after the final ticket completes to verify full-suite regression coverage across `tests/*.test.js` and `src/**/*.test.ts`.
- Reuse existing high-level seams:
  - `tests/shared-io.test.js` for `fsync`, retry, cleanup, and backup helpers.
  - `src/main/library-state/migrations.test.ts`, `tests/library-state.test.js`, and `tests/category-state.test.js` for `.bak` recovery, corrupt quarantine, `ENOENT` guard, and `v2 -> v3` migration.
  - `native/playtime-helper/src/main.rs` (`#[cfg(test)]`) and `tests/playtime-session-manager.test.js` for single-writer `pending_commit`, idempotency, unmatched quarantine, and retryable rename.
  - `src/main/library-state/scanner.test.ts`, `loader.test.ts`, `config.test.ts`, and `actions-logical-group.test.ts` for I/O error preservation, soft-archive/restore, Unicode continuity, path prefix rewrites, `runnerConfig`, and multi-instance action parity.

## Out of Scope

- New renderer UI for manually browsing, searching, or permanently deleting `archivedGames` (archive remains automatic and invisible in the active library grid in this epic).
- Cloud sync or external backup export/import UI.
- Changing the NSIS installer script (`build/installer-shell.nsh`) process termination flow (mitigated cleanly at the journal/idempotency layer instead).
- Separating dev and packaged `library_db.json` paths (`app-paths.ts`).

## Tickets

> **Critical Path & Parallelism:** The critical path is `01 -> 03 -> 04`. Tickets `02`, `03`, and `05` unblock after `01`; execute `02` and `05` sequentially (or merge carefully) because both modify the `DANGEROUS_KEYS` / `isSafeRecordKey` import from `./scanner` in `src/main/library-state/actions.ts` in addition to disjoint functions in `actions.ts` and `index.ts`.

- `01` — Atomic Storage Durability (`fsync`), Rolling Backup, Corrupt Quarantine & Schema v3 (`tickets/01-atomic-durability-backup-and-schema-v3.md`)
- `02` — Single-Writer Playtime Journal Protocol & Idempotent Finalization (`tickets/02-single-writer-playtime-journal-and-idempotency.md`)
- `03` — Non-Destructive Rescan (`archivedGames`), I/O Error Guard & Unicode Continuity (`tickets/03-non-destructive-rescan-and-unicode-continuity.md`)
- `04` — Safe Library Path Reconfiguration (`setupLibrary`, `changeLibraryPath`, `removeLibraryPath`) (`tickets/04-safe-library-path-reconfiguration.md`)
- `05` — Multi-Instance Action Parity, Queue Serialization & Degraded Rollback (`tickets/05-multi-instance-action-parity-and-rollback.md`)
