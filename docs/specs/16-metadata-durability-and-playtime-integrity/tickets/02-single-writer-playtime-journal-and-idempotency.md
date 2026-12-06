# 02 — Single-Writer Playtime Journal Protocol & Idempotent Finalization

## Epic
PRD: Metadata Durability, Single-Writer Playtime & Non-Destructive Library Persistence

## Status
planned

## Blocked by
- `01` — Atomic Storage Durability (`fsync`), Rolling Backup, Corrupt Quarantine & Schema v3

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Convert Rust `playtime-helper` to Journal-Only Writer with Retryable Atomic Rename & Monotonic Duration**:
  - **Files:** **[MODIFY]** [`native/playtime-helper/src/main.rs`](file:///d:/Projects/YumeShelf/native/playtime-helper/src/main.rs)
  - Remove `update_db_finalize` and all reads/writes targeting `library_db.json`. Extract `fn parse_args_from(args: &[String]) -> Result<HelperConfig>` (with `parse_args()` delegating to `std::env::args().collect()`) and keep `--db` accepted as an optional ignored CLI argument so legacy callers do not fail argument parsing.
  - Add bounded retry backoff (5 attempts, 40ms–200ms linear/jittered backoff) around `fs::rename(&temp_path, dest_path)` inside `write_atomic_impl` for transient OS lock errors (`ErrorKind::PermissionDenied`, Windows raw OS errors `5`, `32`, `33`, Unix `EBUSY` = `16`). Extend `write_atomic_impl` with an injectable `rename_fn: R` parameter (and expose a `#[cfg(test)]` wrapper `write_atomic_with_rename_and_retry`) alongside the existing `temp_path_gen` and `backoff` seams (keeping `write_atomic_with_retry_config` forwarding `|src, dst| fs::rename(src, dst)` for existing test callers, and passing `|src, dst| fs::rename(src, dst)` in production `write_atomic`):
    ```rust
    fn write_atomic_impl<G, D, R>(
        dest_path: &Path,
        content: &str,
        mut temp_path_gen: G,
        mut backoff: D,
        mut rename_fn: R,
    ) -> Result<()>
    where
        G: FnMut(&Path, u32) -> PathBuf,
        D: FnMut(u32) -> Duration,
        R: FnMut(&Path, &Path) -> std::io::Result<()>,
    ```
  - Measure elapsed playtime using monotonic `std::time::Instant` anchored to `base_accrued_ms` (from the loaded journal, supporting `attach` resumption across restarts) so NTP wall-clock jumps backward cannot zero out or corrupt `accrued_ms`, while keeping `now_ms()` (`SystemTime`) for `started_at`, `last_heartbeat_at`, and `ended_at`:
    - In `run_attach_mode`, keep `journal.accrued_ms = base_accrued_ms` (removing the wall-clock overwrite `journal.accrued_ms = journal.last_heartbeat_at.saturating_sub(journal.started_at);`), capture `let base_accrued_ms = journal.accrued_ms;` and `let session_start = std::time::Instant::now();`, and pass `(base_accrued_ms, session_start)` to `heartbeat_until_exit` and `(base_accrued_ms, session_start.elapsed().as_millis() as u64)` to `finalize_session`.
    - In both `run_launch_mode` variants (`#[cfg(windows)]` and `#[cfg(not(windows))]`), initialize `let session_start = std::time::Instant::now();`, set `journal.accrued_ms = 0;` (removing `journal.last_heartbeat_at.saturating_sub(journal.started_at)`), and pass `(0, session_start)` to `heartbeat_until_exit` and `(0, session_start.elapsed().as_millis() as u64)` to `finalize_session`.
    - Extract `heartbeat_until_exit_impl` (matching `write_atomic_impl`) accepting `base_accrued_ms: u64`, `heartbeat_interval_ms: u64`, `mut activity_check: F`, `mut elapsed_ms_fn: E` (`E: FnMut() -> u64`), and `mut sleep_fn: S` (`S: FnMut(Duration)`): gate periodic flushes on `elapsed_ms.saturating_sub(last_flush_elapsed_ms) >= heartbeat_interval_ms`, compute `journal.accrued_ms = compute_accrued_ms(base_accrued_ms, elapsed_ms);` on every heartbeat (replacing `now.saturating_sub(started_at)`), and call `sleep_fn(Duration::from_millis(POLL_INTERVAL_MS))`. Keep `heartbeat_until_exit(journal, journal_path, log_path, base_accrued_ms, session_start, activity_check)` as the thin production wrapper forwarding `HEARTBEAT_INTERVAL_MS`, `|| session_start.elapsed().as_millis() as u64`, and `thread::sleep`.
    - Extract a pure helper `compute_accrued_ms(base_accrued_ms: u64, elapsed_ms: u64) -> u64` and pass `(base_accrued_ms, session_start.elapsed().as_millis() as u64)` into `finalize_session` (replacing `ended_at.saturating_sub(journal.started_at)`).
  - Bound `playtime-helper.log` size and sanitize logged user paths:
    - Extract `fn append_log_with_limit(log_path: &Path, message: impl AsRef<str>, max_bytes: u64)` and have `append_log` delegate to it with `const MAX_HELPER_LOG_BYTES: u64 = 5 * 1024 * 1024;`. Before opening `log_path` with `create(true).append(true)`, check `fs::metadata(log_path).map(|m| m.len() >= max_bytes).unwrap_or(false)`; when exceeded, construct `${log_path}.1` via `OsString::push(".1")` and perform best-effort rotation (`let _ = fs::rename(log_path, &rotated);`).
    - Add a UTF-8-safe `sanitize_user_path(raw: &str) -> String` helper that scans across the entire string at valid UTF-8 char boundaries (matching `sanitizeUserPaths` in `src/shared/path-sanitizer.ts`, rather than only checking byte index `0`) to replace all embedded `C:\Users\<name>`, `/Users/<name>`, and `/home/<name>` segments case-insensitively across both `\` and `/` separators for Windows prefixes (e.g., `c:\Users\...`, `C:/Users/...`) with `<USER_DIR>`.
    - Unconditionally pass `message.as_ref()` through `sanitize_user_path` inside `append_log_with_limit` before writing to `log_path` (so `helper start`, `run_launch_mode` `exePath=`, and `helper terminated with runtime error: {err:#}` are all sanitized), and remove the unused `db={}` field from the `main()` startup log line:
      ```rust
      let sanitized = sanitize_user_path(message.as_ref());
      let _ = writeln!(file, "[{}][helper:{}] {}", now_ms(), std::process::id(), sanitized);
      ```
  - Update `finalize_session` to write `journal.status = "pending_commit"`, `journal.ended_at = Some(ended_at)`, `journal.last_heartbeat_at = ended_at`, and `journal.accrued_ms` atomically to `journal_path`, log the `pending_commit` transition, and return `Ok(())` without touching `library_db.json`.
  - Update/add Rust unit tests (`#[cfg(test)]`) verifying: `parse_args_from` parses both legacy (`--journal ... --db ... --log ...`) and `--db`-omitted invocations cleanly without spawning a subprocess, `finalize_session` writes `status: "pending_commit"` and never modifies `db_path`, `compute_accrued_ms` accumulates duration deterministically without sleeps, `heartbeat_until_exit_impl` (with `base_accrued_ms = 5_000`, mock `elapsed_ms_fn` returning `12_500`, zero-sleep `|_| {}`, and `journal.started_at = now_ms() + 60_000`) writes `status == "running"` and `accrued_ms == 17_500` on disk, `append_log_with_limit` rotates to `.1` at a small threshold (e.g., `64` bytes) in a cleaned-up temp dir and persists sanitized `<USER_DIR>` output when given embedded user-directory paths (e.g., `"helper start mode=launch journal=C:\\Users\\田中\\AppData\\session.json exePath=/home/alice/Games/game.sh"` -> `<USER_DIR>\\AppData\\session.json` and `<USER_DIR>/Games/game.sh` with zero raw usernames on disk), `sanitize_user_path` strips embedded and standalone Windows/macOS/Linux user paths including non-ASCII usernames, lowercase drive letters, and forward-slash Windows paths (`C:\Users\田中\Games\game.exe` -> `<USER_DIR>\Games\game.exe`, `c:/Users/田中/Games/game.exe` -> `<USER_DIR>/Games/game.exe`), and `write_atomic_with_rename_and_retry` executes two deterministic zero-sleep retry tests (`backoff = |_attempt| Duration::from_millis(0)`):
    - Transient `ErrorKind::PermissionDenied` (or raw OS sharing error `32` / `EBUSY` `16`) on attempts `0..2` followed by `fs::rename` on attempt `2` succeeds (`rename_calls == 3`) and writes `dest_path` without leaving `.tmp` behind.
    - Exhaustion of all 5 retry attempts returns `Err`, cleans up `.tmp`, and leaves `dest_path` untouched.
  - Run `cargo test --manifest-path native/playtime-helper/Cargo.toml` immediately after Step 1 to verify Rust changes before proceeding to TypeScript steps.

- [x] 2. **Upgrade `finalizeTrackedSession` with Idempotency, Multi-Tier Target Resolution, Archive Fallback & Rollback**:
  - **Files:** **[MODIFY]** [`src/main/library-state/actions.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts), **[MODIFY]** [`src/main/library-state/index.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts)
  - Update `finalizeTrackedSession(context, gameKey, durationMs, endedAt, exePath?, sessionId?)` signature and return type to `Promise<FinalizeTrackedSessionResult>`:
  ```ts
  export interface FinalizeTrackedSessionResult {
      committed: boolean;
      alreadyCommitted?: boolean;
      targetKey?: string;
      targetBucket?: 'games' | 'archivedGames';
      reason?: 'degraded' | 'game-not-found';
  }
  ```
  - Enforce `context.isDegraded?.() === true` both before and after `loadDB()` (logging `console.warn('[LIBRARY_STATE][FINALIZE_TRACKED_SESSION] Operation aborted: database is in DEGRADED state', { gameKey: sanitizeUserPaths(gameKey) })` before throwing `'Database is in degraded state'`).
  - Import `isSafeRecordKey` / `DANGEROUS_KEYS` from `./scanner` (replacing the module-private `DANGEROUS_KEYS` in `actions.ts`) and reject empty/non-string `gameKey` and `DANGEROUS_KEYS` (`__proto__`, `constructor`, `prototype`) at entry (returning `{ committed: false, reason: 'game-not-found' }` without mutating DB):
    ```ts
    if (!isSafeRecordKey(gameKey) || !gameKey.trim()) {
        return { committed: false, reason: 'game-not-found' };
    }
    ```
  - Read `db.committedSessionIds` defensively (`Array.isArray(db.committedSessionIds) ? db.committedSessionIds : []`) and normalize `const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';` before checking or mutating: if `normalizedSessionId` is non-empty and already present, return `{ committed: false, alreadyCommitted: true }` without adding playtime a second time.
  - Resolve the target game across `db.games` first, then `db.archivedGames` (skipping `DANGEROUS_KEYS` and non-plain-object entries via `isPlainObject(record)` when iterating `Object.entries(bucket)` and before reading or mutating `record.playtime` / `record.lastPlayed`), in deterministic priority order:
    1. Exact own key (`Object.prototype.hasOwnProperty.call(bucket, gameKey) && isPlainObject(bucket[gameKey])`).
    2. Platform-normalized key match (`if (normGameKey && normK === normGameKey)` using `normalizePathForPlatform(..., targetPlatform)`).
    3. Platform-normalized `exePath` match (only when both `exePath` and `record.exePath` normalize to non-empty trimmed strings: `if (normExePath && normRecordExe === normExePath)`).
    4. Logical game ID match (`buildLogicalGameId({ ...record, gameKey: k }) === gameKey`, preferring the instance matching `exePath` when present).
  - If no target is found in either `db.games` or `db.archivedGames`, return `{ committed: false, reason: 'game-not-found' }` without mutating or writing the DB.
  - Snapshot the target record and `db.committedSessionIds`; sanitize `durationMs` and `endedAt` at entry (`const safeDurationMs = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;` and `const safeEndedAt = typeof endedAt === 'number' && Number.isFinite(endedAt) && endedAt > 0 ? endedAt : Date.now();`), update `record.playtime = (Number.isFinite(record.playtime) ? record.playtime : 0) + safeDurationMs`, update `lastPlayed = Math.max(record.lastPlayed || 0, safeEndedAt)`, append `normalizedSessionId` (if non-empty) and trim `db.committedSessionIds` to the last `MAX_COMMITTED_SESSION_IDS` entries. Persist via `persistDbDirectly || saveDB`; on write failure, roll back the target record and `committedSessionIds`, emit `console.error('[LIBRARY_STATE][FINALIZE_TRACKED_SESSION] Failed to persist mutation:', { gameKey: sanitizeUserPaths(gameKey), errorChain: extractSanitizedCauseChain(err) })`, and rethrow `err`.
  - Update `createLibraryState` export wiring in `src/main/library-state/index.ts` to forward `sessionId?: string`.

- [x] 3. **Commit `pending_commit` Journals Exclusively in Electron with Serialized Recovery & Unmatched Quarantine**:
  - **Files:** **[MODIFY]** [`src/main/playtime-session-manager/journal.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/journal.ts), **[MODIFY]** [`src/main/playtime-session-manager.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts), **[MODIFY]** [`src/main/playtime-session-manager/injector.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/injector.ts)
  - Keep `ACTIVE_SESSION_STATUSES` as `launching`, `running`, `finalizing` so `pending_commit` journals are not treated as actively running in `overlayGames`.
  - In `src/main/playtime-session-manager/journal.ts`:
    - Validate `raw` journal root shape in `normalizeSessionJournal` (rejecting `!raw || typeof raw !== 'object' || Array.isArray(raw)` before reading properties), and filter `raw.env` through a plain-object check (`typeof raw.env === 'object' && raw.env !== null && !Array.isArray(raw.env)`) and `isSafeRecordKey` (`__proto__`, `constructor`, `prototype`) so arrays and prototype-pollution keys are excluded from `journal.env`.
    - Export `resolveSafeSessionId(rawSessionId: unknown, fallbackFilePath = ''): string` and apply it in `normalizeSessionJournal` and `getSessionJournalPath(sessionId)` (`src/main/playtime-session-manager.ts`, calling `resolveSafeSessionId(sessionId)`):
      ```ts
      import * as crypto from 'node:crypto';
      const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

      export function resolveSafeSessionId(rawSessionId: unknown, fallbackFilePath = ''): string {
          const candidate = String(rawSessionId || '').trim();
          if (candidate && candidate !== '.' && candidate !== '..' && SAFE_SESSION_ID_RE.test(candidate)) {
              return candidate;
          }
          const fallback = fallbackFilePath
              ? path.basename(fallbackFilePath, path.extname(fallbackFilePath)).trim()
              : '';
          if (fallback && fallback !== '.' && fallback !== '..' && SAFE_SESSION_ID_RE.test(fallback)) {
              return fallback;
          }
          return `invalid-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      }
      ```
    - Update `isTransientSessionReadError` to also retry on `'EBUSY'`, `'EPERM'`, and `'EACCES'`, and delegate `writeSessionJournal` to `writeAtomicJson` from `../core/shared-io` (or add unique temp path + `EBUSY`/`EPERM`/`EACCES` rename retry).
  - In `src/main/playtime-session-manager/injector.ts`:
    - Update `injectRunInBackgroundDll` to also return early when `journal.status === 'pending_commit'` (`if (journal.status === 'failed' || journal.status === 'completed' || journal.status === 'pending_commit') { return; }`) so fast game exits do not poll for 15 seconds.
    - Import `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../../shared/path-sanitizer` and sanitize the `execFile` failure log in `injectRunInBackgroundDll`:
      ```ts
      if (error) {
          console.error('[PLAYTIME][SESSIONS] DLL injection failed:', {
              rootPid: journal.rootPid,
              errorChain: extractSanitizedCauseChain(error),
              stderr: stderr ? sanitizeUserPaths(stderr) : ''
          });
      }
      ```
  - Share a single `sessionQueue = createSerializedQueue()` between `refreshSessions` and `launchTrackedGame`'s journal-creation/spawn critical section (calling `await initialize()` before entering `sessionQueue` so `launchTrackedGame` never deadlocks against `initialize()`'s `refreshSessions` call), so overlapping periodic polls, startup recovery, `get-games` IPC calls, and in-flight launches cannot double-process or prematurely finalize a journal concurrently:
    ```ts
    // In launchTrackedGame (after `if (!refreshTimer) await initialize();`):
    await sessionQueue(async () => {
        await ensureSessionInfrastructure();
        await writeSessionJournalImpl(journalPath, initialJournal);
        try {
            const helperPid = spawnHelperImpl({ app, dbFilePath, helperLogPath, log }, 'launch', journalPath);
            if (helperPid > 0) {
                await writeSessionJournalImpl(journalPath, {
                    ...initialJournal,
                    helperPid
                });
                if (runInBackground) {
                    injectRunInBackgroundDll({ app, log, readSessionJournal, delay }, journalPath).catch(err => {
                        console.error('[PLAYTIME][SESSIONS] Failed to inject background DLL:', {
                            sessionId,
                            errorChain: extractSanitizedCauseChain(err)
                        });
                    });
                }
            }
        } catch (error: any) {
            await writeSessionJournalImpl(journalPath, {
                ...initialJournal,
                status: 'failed',
                failureReason: String(error?.message || error || 'failed-to-spawn-helper')
            });
            throw error;
        }
    });
    await refreshSessions({ recover: false, emit: true });
    ```
  - In `recoverJournal`:
    - Handle `journal.status === 'pending_commit'` by calling `commitJournalToLibrary(journal, 'pending-commit-finalized')` (using `journal.endedAt || journal.lastHeartbeatAt || Date.now()`).
    - Handle `journal.status === 'completed'` (legacy journals from pre-upgrade versions) and `journal.status === 'failed'` with `accruedMs <= 0` by removing the journal file and calling `pendingAttachRetries.delete(journal.sessionId)` so `pendingAttachRetries` stays bounded across all terminal paths.
    - Guard fresh `'launching'` journals with `helperPid === 0` that are still within `STALE_LAUNCHING_THRESHOLD_MS` (`isActiveJournal(journal)` returns `true` for `'launching'` when `now - startedAt <= STALE_LAUNCHING_THRESHOLD_MS`), so an external/in-flight launch is never prematurely finalized at `0ms` and recorded in `db.committedSessionIds` before `helperPid` is written:
      ```ts
      if (!helperAlive && !rootAlive) {
          if (journal.status === 'launching' && journal.helperPid === 0 && isActiveJournal(journal)) {
              return { changed: false };
          }
          const result = await commitJournalToLibrary(journal, 'helper-and-root-missing');
          return { changed: result.changed };
      }
      ```
    - Handle `journal.status === 'failed'` with `accruedMs > 0` and stale `!helperAlive && !rootAlive` journals through `commitJournalToLibrary`.
  - Extend `PlaytimeSessionManagerOptions` in `src/main/playtime-session-manager.ts` with optional DI seams (`fs`, `retryDelayMs`, `spawnHelper`, `writeSessionJournal`) defaulting to the production imports (`spawnHelperImpl = spawnHelper`, `writeSessionJournalImpl = writeSessionJournal`, used at all `spawnHelper` and `writeSessionJournal` call sites in `recoverJournal` and `launchTrackedGame`), and import `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../shared/path-sanitizer`:
    ```ts
    export interface PlaytimeSessionManagerOptions {
        app: any;
        BrowserWindow: any;
        libraryState: any;
        refreshIntervalMs?: number;
        fs?: Pick<typeof fs, 'mkdir' | 'readdir' | 'rename'>;
        retryDelayMs?: number;
        spawnHelper?: typeof spawnHelper;
        writeSessionJournal?: typeof writeSessionJournal;
    }
    ```
  - In `commitJournalToLibrary(journal, reason)` and `log(...)`:
    - Update `function log(message: string)` in `src/main/playtime-session-manager.ts` to pass `message` through `sanitizeUserPaths(message)` centrally so every caller (`commitJournalToLibrary`, `recoverJournal`, and `spawnHelper` in `injector.ts`) is protected:
      ```ts
      function log(message: string): void {
          console.log(`[PLAYTIME][SESSIONS] ${sanitizeUserPaths(message)}`);
      }
      ```
    - Wrap `libraryState.finalizeTrackedSession(journal.gameKey, journal.accruedMs, endedAt, journal.exePath, journal.sessionId)` in a `try/catch` block, and sanitize `journal.gameKey` with `sanitizeUserPaths(journal.gameKey)` in `commitJournalToLibrary` log payloads.
    - Delete the journal file (and prune `pendingAttachRetries.delete(journal.sessionId)`) ONLY when `result.committed === true || result.alreadyCommitted === true`.
    - If `finalizeTrackedSession` throws (e.g., `'Database is in degraded state'` or transient disk I/O error): log `console.error('[PLAYTIME][SESSIONS] Failed to commit session journal:', { sessionId: journal.sessionId, gameKey: sanitizeUserPaths(journal.gameKey), reason, errorChain: extractSanitizedCauseChain(error) })` (omitting raw `exePath`/`filePath`), leave the journal file untouched in `playtime-sessions/` for retry on the next recovery cycle, and return `{ changed: false }` so `refreshSessions` continues recovering subsequent journals, recomputes `nextGameState`, and invokes `emitSessionEvents(nextGameState)` to emit `'game-stopped'`.
    - Also sanitize `filePath` and `error` in `loadAllSessionJournals` (`src/main/playtime-session-manager.ts`) using `sanitizeUserPaths(filePath)` and `extractSanitizedCauseChain(error)`, and replace raw `error`/`err` in all remaining `[PLAYTIME][SESSIONS]` `console.error` sites in `src/main/playtime-session-manager.ts` (`initialize()` periodic refresh `catch` and `launchTrackedGame()` `injectRunInBackgroundDll` `catch`):
      ```ts
      // initialize() periodic refresh catch
      console.error('[PLAYTIME][SESSIONS] periodic refresh failed:', {
          errorChain: extractSanitizedCauseChain(error)
      });

      // launchTrackedGame() injectRunInBackgroundDll catch
      console.error('[PLAYTIME][SESSIONS] Failed to inject background DLL:', {
          sessionId,
          errorChain: extractSanitizedCauseChain(err)
      });
      ```
    - If `result.committed === false && result.reason === 'game-not-found'`, sanitize `journal.sessionId` via `resolveSafeSessionId` and verify `unmatched/` root containment inside the `try/catch` block wrapping `fsImpl.mkdir` + `retryRename(journal.filePath, destPath)` (using `retryDelayMs`) so even an unexpected path-resolution error logs `[PLAYTIME][SESSIONS] Failed to quarantine unmatched session journal:` with `extractSanitizedCauseChain(quarantineErr)` (omitting raw `exePath`/`filePath`) and returns `{ changed: false }` without throwing (calling `pendingAttachRetries.delete(journal.sessionId)` on successful quarantine):
      ```ts
      try {
          const unmatchedDir = path.resolve(sessionsDir, 'unmatched');
          const safeSessionId = resolveSafeSessionId(journal.sessionId, journal.filePath);
          const destPath = path.resolve(unmatchedDir, `${safeSessionId}.json`);
          if (!destPath.startsWith(unmatchedDir + path.sep)) {
              throw new Error(`Unsafe unmatched journal destination path for sessionId: ${safeSessionId}`);
          }
          await fsImpl.mkdir(unmatchedDir, { recursive: true });
          await retryRename(journal.filePath, destPath);
          pendingAttachRetries.delete(journal.sessionId);
      } catch (quarantineErr) { ... }
      ```
  - Note: keep passing `--db` in `injector.ts` optional or omit once Rust accepts optional `--db`, keeping `tests/playtime-helper-paths.test.js` and `injector` callers clean.

- [x] 4. **Verify Single-Writer Journal Protocol, Idempotency & Recovery Edge Cases**:
  - **Files:** **[MODIFY]** [`tests/playtime-session-manager.test.js`](file:///d:/Projects/YumeShelf/tests/playtime-session-manager.test.js), **[NEW]** [`src/main/library-state/actions-playtime.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-playtime.test.ts)
  - Test `pending_commit` journal commits playtime/lastPlayed via `libraryState.finalizeTrackedSession`, removes journal on success, and emits `'game-stopped'` cleanly.
  - Test idempotency: re-running `finalizeTrackedSession` or `recoverJournal` with the same `sessionId` (simulating NSIS `taskkill /F` or crash right before journal unlink) does NOT double-count playtime.
  - Test `gameKey` drift: session launched with old `gameKey` matches by `exePath`, case-insensitive key, `logicalGameId`, or `archivedGames` and credits playtime without loss.
  - Test failure retention & loop isolation: when `libraryState` is degraded or `finalizeTrackedSession` throws on one `pending_commit` journal, `initialize()` / `refreshSessions()` does not reject, the journal file remains on disk untouched, subsequent healthy journals still recover, `'game-stopped'` is emitted, and the retained journal commits on a subsequent healthy recovery. Also add explicit assertions in `tests/playtime-session-manager.test.js` for `recoverJournal` handling `status: 'failed'` with `accruedMs > 0` (committed via `finalizeTrackedSession`) versus `accruedMs === 0` (deleted without committing).
  - Test `isTransientSessionReadError` in `tests/playtime-session-manager.test.js` returns `true` for `{ code: 'EBUSY' | 'EPERM' | 'EACCES' }` and `false` for `{ code: 'EIO' }`.
  - Test early exit on `pending_commit` in `injectRunInBackgroundDll` (`tests/playtime-session-manager.test.js`): pass `{ app: { getAppPath: () => tmpDir }, log: () => {}, readSessionJournal: async () => ({ status: 'pending_commit', rootPid: 0 }), delay: async () => { delayCalls++; } }` and assert `delayCalls === 1`.
  - Test concurrent `refreshSessions` and `launchTrackedGame` serialization in `tests/playtime-session-manager.test.js` (wrapping every `createPlaytimeSessionManager` test in `try { ... } finally { manager.dispose(); }`):
    - Invoke `Promise.all([manager.refreshSessions({ recover: true }), manager.refreshSessions({ recover: true })])` against a single `pending_commit` journal on disk with an instrumented `finalizeTrackedSession` (yielding on an async tick) and assert `finalizeTrackedSession` is called exactly once (`calls === 1`).
    - Add a concurrency test injecting `spawnHelper: () => process.pid` and a `writeSessionJournal` seam that writes the initial `'launching'` journal to disk and pauses on a deferred promise while `manager.refreshSessions({ recover: true })` executes concurrently, asserting that `finalizeTrackedSession` is not called prematurely, `committedSessionIds` remains empty, and the `'launching'` journal stays on disk until `launchTrackedGame` finishes.
    - Add a companion test exercising the `recoverJournal` fresh-`'launching'` (`helperPid === 0`) guard directly by writing a fresh `'launching'` journal (`helperPid: 0`, `startedAt: Date.now()`) to disk and calling `await manager.refreshSessions({ recover: true })`, asserting `finalizeTrackedSession` is not called, `committedSessionIds` remains empty, and the journal remains on disk.
  - Test unmatched game & adversarial path traversal (`tests/playtime-session-manager.test.js`): unmatched journal moves to `playtime-sessions/unmatched/` rather than silently deleting, and a journal on disk with `"sessionId": "../../escape"` is quarantined strictly inside `playtime-sessions/unmatched/` and never written outside it. Using the `fs` / `retryDelayMs` seams, also verify both transient `EBUSY` retry recovery and permanent `rename` failure during unmatched quarantine without aborting recovery of subsequent journals or suppressing `'game-stopped'`.
  - Verify `[PLAYTIME][SESSIONS]` logs in `tests/playtime-session-manager.test.js` (via `t.mock.method(console, 'error', ...)` and `t.mock.method(console, 'log', ...)` in `try/finally`):
    - Assert error logs (covering journal commit/load failures, periodic refresh, and DLL injection failure `errorChain`/`stderr`) replace `<USER_DIR>` segments and preserve non-empty `errorChain` without throwing on cyclic or non-Error values.
    - Assert `log(...)` strips `<USER_DIR>` segments from `spawning helper mode=... journal=...` and `commitJournalToLibrary` messages, and ensure `try { ... } finally { manager.dispose(); }` teardown in every new `createPlaytimeSessionManager` test.
  - Test `MAX_COMMITTED_SESSION_IDS` FIFO ring-buffer eviction and numeric boundaries in `src/main/library-state/actions-playtime.test.ts`:
    - Seed `db.committedSessionIds` with 200 entries (`'sess-001'..'sess-200'`), call `finalizeTrackedSession(..., 'sess-201')`, and assert `db.committedSessionIds.length === 200`, `db.committedSessionIds[0] === 'sess-002'`, and `db.committedSessionIds[199] === 'sess-201'`; re-call with `'sess-201'` to confirm deduplication and `'sess-002'` to confirm retention.
    - Call `finalizeTrackedSession` with `durationMs = 0`, `durationMs = -500`, `durationMs = Infinity`, `durationMs = NaN`, and `endedAt = 1000` (when `record.lastPlayed = 5000`), `endedAt = NaN`, and `endedAt = Infinity`; assert `record.playtime` does not decrease or become `null`/`NaN`/`Infinity`, `record.lastPlayed === 5000` when `endedAt = 1000`, and `Number.isFinite(record.lastPlayed) && record.lastPlayed > 0` for non-finite `endedAt`.
  - Test adversarial prototype-pollution keys in `src/main/library-state/actions-playtime.test.ts`: verify `__proto__`, `constructor`, and `prototype` keys in `journal.gameKey`, `db.games`, and `db.archivedGames` (constructed via `JSON.parse('{"__proto__": ...}')` or `Object.defineProperty(..., '__proto__', { value: ..., enumerable: true, configurable: true, writable: true })`) are ignored/rejected without mutating `Object.prototype` (`Object.getPrototypeOf(db.games) === Object.prototype` and `({} as any).polluted === undefined`).
  - Test `finalizeTrackedSession` rollback, degraded guards, and 4-tier cross-platform resolution directly in `src/main/library-state/actions-playtime.test.ts`:
    - **Persistence-Failure Rollback**: Mock `persistDbDirectly` (and fallback `saveDB`) to reject with an I/O error after mutating a matched record and appending `sessionId`; assert `finalizeTrackedSession` rethrows the error and rolls back `record.playtime`, `record.lastPlayed`, and `db.committedSessionIds` to their exact pre-call values.
    - **Pre- and Post-`loadDB()` Degraded Guards**: Assert `finalizeTrackedSession` throws `'Database is in degraded state'` without calling `saveDB`/`persistDbDirectly` or mutating `db` both when `context.isDegraded()` returns `true` before `loadDB()` and when `loadDB()` flips `isDegraded()` to `true`.
    - **4-Tier Resolution Order & `targetPlatform` Parity**: Test `finalizeTrackedSession` directly against `db.games` (priority 1) and `db.archivedGames` (priority 2) for exact own key, `normalizePathForPlatform` key match, `normalizePathForPlatform` `exePath` match, and `buildLogicalGameId` match (preferring the instance matching `exePath`) under both `context.targetPlatform: 'win32'` (case/slash-insensitive) and `'linux'` (case-sensitive), asserting exact `FinalizeTrackedSessionResult` (`{ committed: true, targetKey, targetBucket: 'games' | 'archivedGames' }`).
  - Run `cargo test --manifest-path native/playtime-helper/Cargo.toml` to verify Rust helper unit tests.

## Acceptance Criteria
- [x] Rust `playtime-helper` contains zero code paths reading or writing `library_db.json`; on game exit it atomically writes `status: "pending_commit"` to the session journal with retryable rename and monotonic duration tracking, and `append_log_with_limit` unconditionally sanitizes embedded user-directory paths via `sanitize_user_path` (with `db={}` removed from `main()`).
- [x] Electron `playtime-session-manager` serializes `refreshSessions` and `launchTrackedGame` via a shared `sessionQueue`, guards fresh `'launching'` (`helperPid === 0`) journals in `recoverJournal`, exposes injectable `spawnHelper` and `writeSessionJournal` DI seams on `PlaytimeSessionManagerOptions`, and commits `pending_commit`, stale, and failed-with-accrued journals exclusively through `libraryState.finalizeTrackedSession(..., sessionId)`.
- [x] Duplicate finalization of the same `sessionId` (including crash/NSIS `taskkill /F` recovery) is idempotent via `db.committedSessionIds` and never double-counts playtime.
- [x] `finalizeTrackedSession` resolves drifted keys via exact key, normalized key, `exePath`, `logicalGameId`, and `db.archivedGames` while rejecting `DANGEROUS_KEYS`; journals are deleted ONLY after confirmed commit/dedup, retained on DB error (without aborting `refreshSessions`/`initialize()` or suppressing `'game-stopped'`), and safely quarantined under `unmatched/` via `resolveSafeSessionId` and root-containment validation if truly unmatched.
- [x] `src/main/library-state/actions-playtime.test.ts` verifies `finalizeTrackedSession` persistence-failure rollback, pre/post-`loadDB()` degraded guards, and 4-tier cross-platform target resolution (`win32` and `linux`).
- [x] `injectRunInBackgroundDll` returns early on `pending_commit` journals, and `journal.ts` retries transient `EBUSY`/`EPERM`/`EACCES` errors.
- [x] Execute automated verification command: `npm run typecheck && npm run build:main && npx vitest run src/main/library-state/actions-playtime.test.ts && node --test tests/playtime-session-manager.test.js && cargo test --manifest-path native/playtime-helper/Cargo.toml`.

## Verification Command
```bash
npm run typecheck && npm run build:main && npx vitest run src/main/library-state/actions-playtime.test.ts && node --test tests/playtime-session-manager.test.js && cargo test --manifest-path native/playtime-helper/Cargo.toml
```
