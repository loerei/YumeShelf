# 01 — Atomic Storage Durability (`fsync`), Rolling Backup, Corrupt Quarantine & Schema v3

## Epic
PRD: Metadata Durability, Single-Writer Playtime & Non-Destructive Library Persistence

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Add `fsync`, Rolling Backup, and Shared Recovery Helper to `shared-io`**:
  - **Files:** **[MODIFY]** [`src/main/core/shared-io.ts`](file:///d:/Projects/YumeShelf/src/main/core/shared-io.ts)
  - Extend `AtomicFsAdapter` with optional `open` (`{ writeFile, sync, close }`) and `copyFile` methods so existing lightweight virtual FS mocks remain compatible.
  - Upgrade `writeAtomicJson` so that when writing via Node `fs` (or a mock implementing `open`), it opens the sibling `.tmp` file (`fs.open(tmpPath, 'w')`), writes UTF-8 JSON, calls `handle.sync()` (`fsync`), closes `handle` on the happy path before `rename` (`await handle.close(); handle = undefined;`), and retries `rename` on `EBUSY`/`EPERM`/`EACCES`. In `catch`, close any remaining open `handle` via `await handle.close().catch(() => {})` before unlinking `tmpPath` so a secondary `close()` error never masks a primary `ENOSPC`/`EIO` error.
  - Import `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../../shared/path-sanitizer` in `src/main/core/shared-io.ts`.
  - Export reusable helpers `writeAtomicJsonWithBackup(filePath, data, options)` (extracting an internal `writeAtomicString` helper or accepting pre-serialized JSON so `writeAtomicJsonWithBackup` calls `JSON.stringify(data, null, 2)` once and reuses the string for both the atomic primary write and the best-effort atomic write to `${filePath}.bak`, logging `console.warn('[SHARED_IO][BACKUP_WRITE_FAIL] Failed to update rolling .bak snapshot:', { filePath: sanitizeUserPaths(filePath), errorChain: extractSanitizedCauseChain(backupErr) })` if the `.bak` write fails), `quarantineCorruptFile(filePath, options)` (renames or copies malformed primary file to `${filePath}.corrupt.${Date.now()}` without throwing on secondary failure, logging `console.warn('[SHARED_IO][QUARANTINE_FAIL] Failed to quarantine corrupt file:', { filePath: sanitizeUserPaths(filePath), errorChain: extractSanitizedCauseChain(quarantineErr) })` if quarantine fails), and `readJsonWithBackupRecovery<T>(filePath, options)` (centralizes primary read/validation, `.corrupt.<ts>` quarantine, `.bak` fallback recovery, and `hasLoadedBefore` `ENOENT` protection).
  - When primary read returns `ENOENT` and `hasLoadedBefore === false`, check `${filePath}.bak` before returning `{ status: 'cold-start' }`: recover intact `.bak` data (`{ status: 'restored', data }`), return `{ status: 'cold-start' }` only when reading `.bak` also fails with `ENOENT`, and return `{ status: 'degraded', ... }` if `.bak` exists on disk but is corrupt or fails `validate`.
  - Keep `validate` strictly for plain-object/structural validity (`raw !== null && typeof raw === 'object' && !Array.isArray(raw)`). If writing a recovered `.bak` payload back to `filePath` fails (e.g., `ENOSPC` / `EPERM`), `writeAtomicJson` cleans up `.tmp` and `readJsonWithBackupRecovery` returns `{ status: 'degraded', reason: 'read-error', error, backupError }`.
  ```ts
  export interface AtomicFileHandle {
      writeFile(data: string, encoding?: BufferEncoding): Promise<void>;
      sync(): Promise<void>;
      close(): Promise<void>;
  }

  export interface AtomicFsAdapter {
      writeFile(path: string, data: string): Promise<void>;
      open?(path: string, flags: string): Promise<AtomicFileHandle>;
      readFile?(path: string, options?: any): Promise<string>;
      stat?(path: string): Promise<{ size?: number; [key: string]: any }>;
      rename?(oldPath: string, newPath: string): Promise<void>;
      copyFile?(src: string, dest: string): Promise<void>;
      unlink?(path: string): Promise<void>;
      mkdir?(path: string, options?: any): Promise<void>;
  }

  export interface BackupRecoveryOptions<T> {
      fs?: AtomicFsAdapter;
      retryCount?: number;
      retryDelayMs?: number;
      hasLoadedBefore?: boolean;
      validate?: (raw: unknown) => raw is T;
      onBackupRestored?: (recovered: T) => void | Promise<void>;
  }

  export type BackupRecoveryResult<T> =
      | { status: 'ok'; data: T }
      | { status: 'cold-start' }
      | { status: 'restored'; data: T }
      | {
          status: 'degraded';
          reason: 'zero-byte-file' | 'read-error' | 'invalid-shape' | 'missing-after-load';
          error?: unknown;
          backupError?: unknown;
        };
  ```

- [ ] 2. **Add Schema v3 (`archivedGames` & `committedSessionIds`) Migration**:
  - **Files:** **[MODIFY]** [`src/main/library-state/migrations.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.ts), **[MODIFY]** [`src/main/library-state/scanner.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts)
  - Export `export const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);` and `export function isSafeRecordKey(key: unknown): key is string` from `src/main/library-state/scanner.ts` for shared prototype-pollution filtering across `library-state` modules (`migrations.ts`, `actions.ts`, `loader.ts`, `continuity.ts`, `config.ts`).
  - Bump `CURRENT_SCHEMA_VERSION = 3` and export `MAX_COMMITTED_SESSION_IDS = 200`.
  - Add `runnerConfig?: Record<string, any>;` explicitly to `StoredGameRecord` for static type visibility across `migrations.ts` and `loader.ts`.
  - Export `ArchivedGameReason` and `ArchivedGameRecord` interfaces, and extend `LibraryDatabase` with `archivedGames: Record<string, ArchivedGameRecord>` and `committedSessionIds: string[]`.
  - Implement and register `migrationM2to3`: initializes `db.archivedGames` (preserving valid existing entries while filtering `__proto__`/`constructor`/`prototype` keys via `isSafeRecordKey`) and `db.committedSessionIds` (deduplicated array of non-empty strings trimmed to the most recent `MAX_COMMITTED_SESSION_IDS`).
  - Update `migrationM0to1` root-key skip list to also skip `'archivedGames'` and `'committedSessionIds'`.
  ```ts
  export type ArchivedGameReason =
    | 'missing-on-scan'
    | 'library-path-removed'
    | 'library-path-changed'
    | 'library-setup-replaced'
    | 'manual-exe-missing';

  export interface ArchivedGameRecord extends StoredGameRecord {
    archivedAt: number;
    archiveReason: ArchivedGameReason;
    archivedFromKey: string;
  }

  export interface LibraryDatabase {
    schemaVersion: number;
    config: LibraryConfig;
    games: Record<string, StoredGameRecord>;
    archivedGames: Record<string, ArchivedGameRecord>;
    committedSessionIds: string[];
    titleResolutionConfig?: {
      titleDisplayMode?: string;
      displayProductCodes?: boolean;
      preferredLocale?: string;
    };
    [key: string]: any;
  }
  ```

- [ ] 3. **Add Rolling `.bak` Recovery, Corrupt Quarantine & Post-Load `ENOENT` Guard to `library-state` and `category-state`**:
  - **Files:** **[MODIFY]** [`src/main/library-state/index.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts), **[MODIFY]** [`src/main/category-state/index.ts`](file:///d:/Projects/YumeShelf/src/main/category-state/index.ts)
  - Persist `library_db.json` and `category_state.json` through `writeAtomicJsonWithBackup` so a valid sibling `.bak` snapshot is always maintained alongside the primary file.
  - Track `hasLoadedPersistentState` per service instance: set `true` **only** when `readJsonWithBackupRecovery` returns `'ok'` or `'restored'`, when `options.loadDB()` succeeds, or when `persistDbDirectly` / `persistCategoryStateDirectly` succeeds — **never** on `'cold-start'` (`ENOENT` on a fresh install with no file on disk yet).
  - Import `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../../shared/path-sanitizer` in `src/main/library-state/index.ts` and `src/main/category-state/index.ts`.
  - Delegate primary load, `.corrupt.<ts>` quarantine, `.bak` recovery, and `hasLoadedPersistentState` `ENOENT` protection to `readJsonWithBackupRecovery` from `src/main/core/shared-io.ts` (preserving `options.loadDB` test seams in `library-state/index.ts`), passing a plain-object root shape predicate (`raw !== null && typeof raw === 'object' && !Array.isArray(raw)`):
    - In `src/main/library-state/index.ts`, update the `options.loadDB` `ENOENT` handler to enforce the same `hasLoadedPersistentState` guard: if `hasLoadedPersistentState === true`, set `isDegradedState = true`, log `[LIBRARY_STATE] Storage load failed, entering degraded state:` with `dbFilePath: sanitizeUserPaths(options.dbFilePath)`, `reason: 'missing-after-load'`, and `errorChain: extractSanitizedCauseChain(err)`, and return `(cachedDb || {}) as LibraryDatabase`; on genuine cold start (`!hasLoadedPersistentState`), set `isDegradedState = false` and return `{ schemaVersion: CURRENT_SCHEMA_VERSION, config: normalizeLibraryConfigShape({}, targetPlatform), games: {}, archivedGames: {}, committedSessionIds: [] }`.
    - In `src/main/category-state/index.ts`, enforce the plain-object root shape predicate before calling `normalizeCategoryState(raw)` on both primary load and `.bak` recovery.
    - In `src/main/library-state/index.ts`, evaluate `schemaVersion > CURRENT_SCHEMA_VERSION` *after* `readJsonWithBackupRecovery` returns `'ok'` or `'restored'` so a future-version primary `library_db.json` enters `isDegradedState = true` without being quarantined to `.corrupt.<ts>` or overwritten by `.bak`. Run storage migrations when the loaded/restored DB is on an older version.
    - When `readJsonWithBackupRecovery` returns `'restored'`, set `isDegradedState = false`, update cache, and log structured recovery telemetry (`[LIBRARY_STATE][BACKUP_RESTORED]` / `[CATEGORY_STATE][BACKUP_RESTORED]`), passing file paths through `sanitizeUserPaths`.
    - When `readJsonWithBackupRecovery` returns `'degraded'`, enter `isDegradedState = true` (blocking all writes), forward `errorChain: extractSanitizedCauseChain(error)` and `backupErrorChain: backupError ? extractSanitizedCauseChain(backupError) : undefined` (and `sanitizeUserPaths` on `options.dbFilePath` / `stateFile` across all log sites in `library-state/index.ts` and `category-state/index.ts`, including `{ stateFile: sanitizeUserPaths(stateFile) }` in the `[CATEGORY_STATE] Persistence aborted: category state is in DEGRADED state.` warning for diagnostic parity with `[LIBRARY_STATE]`), and return `cachedDb || {}` / `cachedState || emptyState`.
    - In `src/main/library-state/index.ts` (`loadDB` migration `catch` blocks), replace raw `rollbackErr`, `originalError: err`, and `error: err` in `[STORAGE_MIGRATIONS]` log sites with sanitized paths and cause chains:
      ```ts
      console.error('[STORAGE_MIGRATIONS] Secondary category rollback failed:', {
          dbFilePath: sanitizeUserPaths(options.dbFilePath),
          rollbackErrorChain: extractSanitizedCauseChain(rollbackErr),
          originalErrorChain: extractSanitizedCauseChain(err)
      });
      ...
      console.error('[STORAGE_MIGRATIONS] Migration runner failed, entering degraded state:', {
          dbFilePath: sanitizeUserPaths(options.dbFilePath),
          initialVersion,
          targetVersion: CURRENT_SCHEMA_VERSION,
          errorChain: extractSanitizedCauseChain(err)
      });
      ```
  - Genuine cold start (`status: 'cold-start'`) returns a fresh v3 `LibraryDatabase` (`archivedGames: {}`, `committedSessionIds: []`) or empty `CategoryState` without entering degraded mode.
  - Re-export `ArchivedGameRecord`, `ArchivedGameReason`, and `MAX_COMMITTED_SESSION_IDS` from `src/main/library-state/index.ts`.

- [ ] 4. **Verify Storage Durability, Backup Recovery & Schema v3 Migrations in Automated Tests**:
  - **Files:** **[MODIFY]** [`tests/shared-io.test.js`](file:///d:/Projects/YumeShelf/tests/shared-io.test.js), **[MODIFY]** [`src/main/library-state/migrations.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.test.ts), **[MODIFY]** [`tests/library-state.test.js`](file:///d:/Projects/YumeShelf/tests/library-state.test.js), **[MODIFY]** [`tests/category-state.test.js`](file:///d:/Projects/YumeShelf/tests/category-state.test.js)
  - Assert `handle.sync()` and `handle.close()` execute before `rename`, and both `handle.close()` and `tmpPath` cleanup (`unlink(tmpPath)`) execute when `sync()` throws.
  - Assert `writeAtomicJsonWithBackup` creates/updates `.bak` and does not fail the primary write if secondary backup copy fails; in `tests/shared-io.test.js`, capture `console.warn` via `t.mock.method(console, 'warn', ...)` (or `try/finally`) and assert both that `writeAtomicJsonWithBackup` and `quarantineCorruptFile` resolve without throwing when secondary `.bak` write or quarantine fails AND that `[SHARED_IO][BACKUP_WRITE_FAIL]` / `[SHARED_IO][QUARANTINE_FAIL]` is emitted with sanitized `<USER_DIR>` `filePath` and non-empty `errorChain`.
  - Assert `readJsonWithBackupRecovery` recovers from `.bak` on primary `ENOENT` even when `hasLoadedBefore === false`, returns `'cold-start'` when both primary and `.bak` return `ENOENT`, and returns `'degraded'` when primary returns `ENOENT` and `.bak` is corrupt.
  - Assert 0-byte, truncated JSON, or non-object (`null` / `[]`) primary file is quarantined to `.corrupt.<ts>` and automatically recovered from `.bak` (for both `library_db.json` and `category_state.json`), and enters degraded mode when `.bak` is absent or corrupt (explicitly testing `.bak` present *and* corrupt, e.g. truncated JSON or `[]`, in both `tests/library-state.test.js` and `tests/category-state.test.js`):
    - In `tests/category-state.test.js:89-95` (`loadCategoryState is a pure read and never writes to disk`), update `wrappedFs` (which spreads `...fs`) to also spy/wrap `open` (or set `open: undefined`) so `writeCalls` increments when `writeAtomicJson` uses `handle.sync()` via `open()`.
    - In `tests/category-state.test.js:128-153` and `tests/library-state.test.js:516`, remove/corrupt `.bak` (or split into `.bak`-present vs `.bak`-absent vs `.bak`-corrupt cases) and update `fs.stat(stateFile)` / `fs.stat(dbFilePath)` assertions (which would otherwise throw `ENOENT` after `quarantineCorruptFile` renames the 0-byte primary file) to verify the `.corrupt.<ts>` file exists with size `0` and no primary file was rewritten while degraded.
    - In `tests/library-state.test.js:501,523`, update `initial.schemaVersion` expectation from `2` to `3` and update `assert.deepEqual(recovered, validDb)` to expect the v3-migrated shape (`schemaVersion: 3`, `archivedGames: {}`, `committedSessionIds: []`).
  - Assert that when writing a recovered `.bak` payload back to the primary path fails (e.g., `ENOSPC` / `EPERM`), `readJsonWithBackupRecovery` cleans up `.tmp` and returns `{ status: 'degraded', reason: 'read-error', error, backupError }`.
  - Assert `library_db.json` with a future `schemaVersion > CURRENT_SCHEMA_VERSION` enters degraded mode without quarantining the primary file or overwriting it with `.bak`.
  - Assert transient `ENOENT` after a prior successful load does NOT reset `isDegradedState` to `false` or return an empty DB in both `tests/library-state.test.js` and `tests/category-state.test.js` (recovers from `.bak` if present or enters degraded mode if `.bak` is absent), whereas calling `loadDB()` / `loadCategoryState()` twice on a fresh install with no file on disk remains `'cold-start'` (not degraded). Also assert in `tests/library-state.test.js` (capturing `console.error` via `t.mock.method` / `try/finally`) that `[LIBRARY_STATE]` and `[STORAGE_MIGRATIONS]` error logs on failed loads/migrations replace `<USER_DIR>` segments and preserve non-empty `errorChain` / `originalErrorChain` without throwing on cyclic or non-Error values.
  - Assert `options.loadDB` `ENOENT` behavior in `src/main/library-state/migrations.test.ts`: initial `ENOENT` returns `{ schemaVersion: 3, archivedGames: {}, committedSessionIds: [], games: {} }` with `isDegraded() === false`, and `ENOENT` after a prior successful load sets `isDegraded() === true` and returns the cached DB.
  - Assert `v0 -> v1 -> v2 -> v3` and `v2 -> v3` migrations initialize `archivedGames` and `committedSessionIds` losslessly, cap `committedSessionIds` at 200, and strip prototype-pollution keys:
    - Update existing `CURRENT_SCHEMA_VERSION === 2` / `schemaVersion === 2` / `targetVersion: 2` assertions in `src/main/library-state/migrations.test.ts` (at lines `58-150`, `180`, `296`, `446-454`, `497-505`, `547`, and `1484`, preserving explicit `targetVersion = 2` at line `148`) to `3`, and update the `resetMigrationsForTest` (`lines 85-91`) and missing-migration (`line 165`) tests to register/target version `4` (`{ schemaVersion: 3 }, mockContext, 'win32', 4`).
    - Import `sanitizeUserPaths` from `../../shared/path-sanitizer` in `src/main/library-state/migrations.test.ts` and update log-payload assertions:
      - Lines `275`, `329`, `352`, and `381`: update `dbFilePath: dbPath` to `dbFilePath: sanitizeUserPaths(dbPath)`.
      - Lines `350-353` (`array_db.json` non-plain-object test): match the `readJsonWithBackupRecovery` degraded log format (`[LIBRARY_STATE] Storage load failed, entering degraded state:` with `dbFilePath: sanitizeUserPaths(dbPath)`, `reason: 'invalid-shape'`, and `errorChain`).
      - Lines `641-644`: update `{ rollbackErr: expect.any(Error), originalError: expect.any(Error) }` to `{ dbFilePath: '', rollbackErrorChain: expect.any(Array), originalErrorChain: expect.any(Array) }`.
      - Line `1467`: update `{ initialVersion: 0, targetVersion: 2, error: expect.any(Error) }` to `{ dbFilePath: sanitizeUserPaths(dbPath), initialVersion: 0, targetVersion: 3, errorChain: expect.any(Array) }`.

## Acceptance Criteria
- [ ] `writeAtomicJson` flushes sibling temporary files via `handle.sync()` and closes handles before `rename`, while preserving fallback compatibility for mock `AtomicFsAdapter` implementations without `open`.
- [ ] Persisting `library_db.json` or `category_state.json` atomically maintains a sibling `.bak` snapshot.
- [ ] A 0-byte, syntactically corrupt, or non-object (`null` / `[]`) primary JSON file is quarantined as `.corrupt.<timestamp>` and transparently restored from `.bak` via `readJsonWithBackupRecovery` without entering permanent degraded mode; when `.bak` is also missing or corrupt (or primary restore write fails), degraded mode blocks writes.
- [ ] A `library_db.json` with `schemaVersion > CURRENT_SCHEMA_VERSION` enters degraded mode without quarantining or overwriting the primary file.
- [ ] A transient `ENOENT` occurring after a database has already been loaded never silently resets `library_db.json` to an empty `{ games: {} }`.
- [ ] `CURRENT_SCHEMA_VERSION` is `3` and `migrationM2to3` initializes `archivedGames` and bounded `committedSessionIds` without data loss.
- [ ] Execute automated verification command: `npm run typecheck && npm run build:main && npx vitest run src/main/library-state/migrations.test.ts && node --test tests/shared-io.test.js tests/library-state.test.js tests/category-state.test.js`.

## Verification Command
```bash
npm run typecheck && npm run build:main && npx vitest run src/main/library-state/migrations.test.ts && node --test tests/shared-io.test.js tests/library-state.test.js tests/category-state.test.js
```
