# 02 — Atomic Backup/Restore Snapshot Store & Resume-Safe Translation Cache

## Epic
PRD: RPG Maker MV/MZ Pre-Translator Task Add-on (`yumeshelf/addon-rpgm-pretranslator`)

## Status
planned

## Blocked by
- `01.2` — Visual-Width Word-Wrapper, Strict-Whitelist Extractor & Lossless JSON Patcher

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; keep all persistent state strictly inside `YUMESHELF_ADDON_DATA_DIR` and never write backup artifacts inside the game directory.

Build the crash-safe filesystem layer, immutable first-run SHA-256 backup/restore snapshot store, and per-game versioned resume-safe translation cache reusing `src/utils/path-safety.ts` from Ticket `01.1`.

- [ ] 1. **Atomic Sibling File Writer, Cancellable Sleep & Safe Filesystem Utilities**:
  - **Files:** **[NEW]** `src/utils/sleep.ts`, **[NEW]** `src/storage/atomic-fs.ts`
  - Implement shared `cancellableSleep(ms: number, signal?: AbortSignal): Promise<void>` in `src/utils/sleep.ts` that short-circuits pre-aborted signals, enforces finite non-negative bounds capped at Node's 32-bit signed `setTimeout` ceiling (`2_147_483_647` ms), clears its `setTimeout` handle on abort, and detaches its `'abort'` listener on normal timer completion (preventing listener leaks across long-running retries and chunk loops):
    ```ts
    export const MAX_SLEEP_MS = 2_147_483_647;

    export function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException('Aborted', 'AbortError')
        );
      }
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_SLEEP_MS) {
        return Promise.reject(
          new RangeError(
            `sleep duration must be a finite number in [0, ${MAX_SLEEP_MS}] (got ${String(ms)})`
          )
        );
      }
      if (ms === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(
            signal?.reason instanceof Error
              ? signal.reason
              : new DOMException('Aborted', 'AbortError')
          );
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    ```
  - Implement `writeFileAtomic(targetPath, data, options?)`:
    - Generate a **unique** sibling temp filename per write (`${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp` in `path.dirname(targetPath)`, preventing `EXDEV` and concurrent `.tmp` collisions).
    - Accept injectable operational options (`{ readonly signal?: AbortSignal; readonly maxRenameAttempts?: number; readonly retryDelayMs?: number; readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>; readonly renameFn?: (oldPath: string, newPath: string) => Promise<void> }`), defaulting `options.sleepFn` to `cancellableSleep` imported from `'../utils/sleep.js'`.
    - Call `options?.signal?.throwIfAborted()` immediately at function entry before `fs.open(tmpPath, 'wx')` so direct callers passing an already-aborted `AbortSignal` fail fast without creating and unlinking a temporary file on disk.
    - Open the unique sibling temp file with exclusive creation flags (`fs.open(tmpPath, 'wx')` / `O_CREAT | O_EXCL | O_WRONLY`), `fsync` the file handle before `close()`, retry `renameFn` (defaulting to `fs.rename`) with bounded backoff (default up to 5 attempts) on Windows `EBUSY`/`EPERM`/`EACCES`, and always close the `FileHandle` inside `catch`/`finally` **before** calling `fs.unlink(tmpPath)` on `ENOSPC`, `AbortError`, or rename failure (preventing Windows `EBUSY`/`EPERM` unlink errors).
  - Provide SHA-256 hashing helper and reuse `assertContainedPath` from `src/utils/path-safety.ts` for all target and relative file paths.

- [ ] 2. **Immutable First-Run Backup & Verified Restore Manager**:
  - **Files:** **[NEW]** `src/storage/backup-store.ts`
  - Key backups by `computeGameHash(gameDir)` (`src/utils/path-safety.ts`) under `<addonDataDir>/backups/<gameHash>/` with `manifest.json` conforming to `BackupManifestV1` (using `gameHash` and NEVER persisting raw host `gameDir` paths):
    ```ts
    export interface BackupManifestV1 {
      readonly schemaVersion: 1;
      readonly gameHash: string;
      readonly layout: 'data' | 'www/data';
      readonly createdAt: string;
      readonly files: Readonly<Record<string, { readonly sha256: string; readonly size: number }>>;
    }

    export interface BackupReadyResult {
      readonly status: 'created' | 'existing';
      readonly gameHash: string;
      readonly backupFilesDir: string;
      readonly manifest: BackupManifestV1;
    }

    export interface RestoreBackupResult {
      readonly restoredFiles: number;
      readonly layout: 'data' | 'www/data';
    }

    export type ReadFileBufferFn = (
      filePath: string,
      options?: { readonly signal?: AbortSignal }
    ) => Promise<Buffer>;

    export function ensureBackup(
      addonDataDir: string,
      gameDir: string,
      layout: 'data' | 'www/data',
      targetFiles: readonly string[],
      signal?: AbortSignal,
      deps?: { readonly readFileFn?: ReadFileBufferFn }
    ): Promise<BackupReadyResult>;

    export function restoreBackup(
      addonDataDir: string,
      gameDir: string,
      signal?: AbortSignal,
      deps?: { readonly readFileFn?: ReadFileBufferFn }
    ): Promise<RestoreBackupResult>;
    ```
  - Require `addonDataDir: string` as an explicit injected parameter on every storage boundary in `src/storage/*`; NEVER read `process.env.YUMESHELF_ADDON_DATA_DIR` inside `src/storage/*`.
  - Implement a single canonical disk-ingress boundary parser `parseBackupManifestV1(raw: unknown, expectedGameHash: string): BackupManifestV1`, invoked by BOTH `ensureBackup` and `restoreBackup`, throwing `BackupIntegrityError` (setting `this.name = 'BackupIntegrityError'` in its constructor) on any violation (including wrapping `JSON.parse` `SyntaxError` failures on `manifest.json` into `new BackupIntegrityError(..., { cause: err })` so corrupt JSON fails closed with zero `gameDir` mutations):
    - `raw` is a non-null plain object free of forbidden prototype-pollution keys (`__proto__`, `constructor`, `prototype`) recursively across the parsed manifest tree (root, `files`, and every `files[relPath]` entry).
    - `schemaVersion === 1`.
    - `gameHash === expectedGameHash` (64-char hex).
    - `layout === 'data' || layout === 'www/data'` (closed union check—critical for `restoreBackup`, which derives `gameDir/<layout>/` from the manifest rather than re-detecting layout).
    - `typeof createdAt === 'string' && createdAt.length > 0`.
    - `files` is a non-empty plain object (`Object.keys(files).length > 0`) whose every `relPath` key satisfies `isWhitelistedRpgmDataFile(relPath)` (from `src/rpgm/layout.ts` — rejecting `/`, `\`, `:`, `\0`, `.`, `..`, nested paths, and non-whitelisted filenames symmetrically across Windows/macOS/Linux with `BackupIntegrityError`), and whose every value is a non-null plain object with a 64-char hex `sha256` (`/^[a-f0-9]{64}$/i`, normalized via `entry.sha256.toLowerCase()` in the returned `BackupManifestV1`) and `Number.isSafeInteger(entry.size) && entry.size >= 0`; materialize the validated `manifest.files` map via `Object.create(null)`.
  - Enforce a **two-step containment chain** (`addonDataDir -> backupFilesDir -> file` and `gameDir -> gameDir/<layout> -> file`) AND explicit `AbortSignal` propagation across `ensureBackup` and `restoreBackup`:
    - Call `signal?.throwIfAborted()` at function entry and at the start of every per-file loop iteration in `ensureBackup` (both existing-backup SHA-256 verification and first-run snapshot creation) and during `restoreBackup`'s pre-mutation verification phase.
    - Forward `{ signal }` to `readFileFn(srcPath, { signal })` (defaulting `const readFileFn: ReadFileBufferFn = deps?.readFileFn ?? fs.readFile`) and `writeFileAtomic(destPath, buf, { signal })` in `ensureBackup`, and to `readFileFn(srcPath, { signal })` in `restoreBackup`'s pre-mutation verification phase. Keep `restoreBackup`'s post-verification atomic restore loop un-aborted once mutations begin (matching `manifest.json`'s `cancellable: false` invariant) so a restore either aborts cleanly with zero `gameDir` mutations or completes atomically.
    - In every `catch (err)` block inside `ensureBackup` and `restoreBackup` that wraps filesystem/read errors into `BackupIntegrityError`, rethrow abort errors **before** wrapping:
      ```ts
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      ```
  - `ensureBackup(addonDataDir, gameDir, layout, targetFiles, signal)`:
    - Probe `manifest.json`: if `addonDataDir` itself is missing (`ENOENT` on `fs.stat(addonDataDir)`), proceed to first-run creation; otherwise validate `const safeManifestPath = await assertContainedPath(addonDataDir, manifestPath)` BEFORE reading `manifest.json` (mapping any symlink/containment rejection to `BackupIntegrityError` with zero `gameDir` mutations), and treat ONLY `ENOENT` on `safeManifestPath` as triggering first-run snapshot creation (failing closed with `BackupIntegrityError` on `EACCES`/`EISDIR` or corrupt JSON).
    - **Existing backup**: map missing `addonDataDir` or `backupFilesDir` (`ENOENT`) to `BackupIntegrityError`, parse `safeManifestPath` via `parseBackupManifestV1(..., expectedGameHash)`, verify `manifest.layout === layout`, anchor `const safeBackupFilesDir = await assertContainedPath(addonDataDir, backupFilesDir)` and `const safeGameDataDir = await assertContainedPath(gameDir, path.join(gameDir, layout))`, validate every `relPath` against `safeBackupFilesDir` (`assertContainedPath(safeBackupFilesDir, path.join(safeBackupFilesDir, relPath))`), AND verify both `buf.length === entry.size` and the SHA-256 digest of **every** backed-up file under `safeBackupFilesDir` (not mere file existence), throwing `BackupIntegrityError` with zero mutations to `gameDir` if any file is missing or corrupted. Return `{ status: 'existing', gameHash, backupFilesDir: safeBackupFilesDir, manifest }` WITHOUT overwriting the pristine snapshot.
    - **First-run creation**: reject empty `targetFiles` (`if (targetFiles.length === 0) throw new BackupIntegrityError(...)`) and validate `isWhitelistedRpgmDataFile(relPath)` for every entry in `targetFiles` (throwing `BackupIntegrityError` before copying any files or committing `manifest.json`), call `await fs.mkdir(addonDataDir, { recursive: true })`, anchor `const safeManifestPath = await assertContainedPath(addonDataDir, manifestPath)` (mapping any symlink/containment rejection to `BackupIntegrityError` with zero mutations), `const safeBackupFilesDir = await assertContainedPath(addonDataDir, backupFilesDir)`, and `const safeGameDataDir = await assertContainedPath(gameDir, path.join(gameDir, layout))`, create `await fs.mkdir(safeBackupFilesDir, { recursive: true })`, and for each `relPath` validate both `assertContainedPath(safeGameDataDir, path.join(safeGameDataDir, relPath))` and `assertContainedPath(safeBackupFilesDir, path.join(safeBackupFilesDir, relPath))`, reading each source file once into a `Buffer`, computing its `sha256`/`size` from that exact `Buffer`, and writing that same `Buffer` via `writeFileAtomic` (eliminating copy-vs-hash TOCTOU), then atomically commit `safeManifestPath` (with `gameHash`, zero host filesystem paths) last, returning `{ status: 'created', gameHash, backupFilesDir: safeBackupFilesDir, manifest }`.
  - `restoreBackup(addonDataDir, gameDir, signal)`: map missing `addonDataDir`, `manifestPath`, or `backupFilesDir` (`ENOENT`) and any symlink/containment rejection to `BackupIntegrityError` with zero `gameDir` mutations; validate `const safeManifestPath = await assertContainedPath(addonDataDir, manifestPath)` BEFORE `fs.readFile(safeManifestPath)`, parse `safeManifestPath` via `parseBackupManifestV1(..., expectedGameHash)`, anchor `const safeBackupFilesDir = await assertContainedPath(addonDataDir, backupFilesDir)` and `const safeGameDataDir = await assertContainedPath(gameDir, path.join(gameDir, manifest.layout))`, complete ALL backup-file containment (`assertContainedPath(safeBackupFilesDir, path.join(safeBackupFilesDir, relPath))`), `buf.length === entry.size`, and SHA-256 verifications BEFORE touching `gameDir`—retaining the verified `Map<string, Buffer>` in memory (aborting cleanly with `BackupIntegrityError` and zero mutations on corruption)—then call `await fs.mkdir(safeGameDataDir, { recursive: true })` and re-anchor `const verifiedGameDataDir = await assertContainedPath(gameDir, safeGameDataDir)` before validating (`assertContainedPath(verifiedGameDataDir, path.join(verifiedGameDataDir, relPath))`) and atomically writing those exact verified `Buffer`s (avoiding a second disk read pass and eliminating any TOCTOU window between SHA-256 verification and file restoration), returning `{ restoredFiles, layout }` (`RestoreBackupResult`).

- [ ] 3. **Per-Game Versioned Deduplication & Resume-Safe Translation Cache**:
  - **Files:** **[NEW]** `src/storage/translation-cache.ts`
  - Partition cache files per game under `<addonDataDir>/cache/<gameHash>/<provider>-<modelHash>-<safeTargetLang>.json` using `computeGameHash(gameDir)` (requiring `addonDataDir: string` in `TranslationCache`'s constructor/factory options; never reading `process.env.YUMESHELF_ADDON_DATA_DIR`):
    - Validate `targetLang` against `/^[A-Za-z0-9_-]{2,16}$/` at ingress (rejecting path separators/`..`) and use `safeTargetLang = targetLang.toLowerCase()` exclusively for the cache filename (ensuring case-consistent filenames across Windows/macOS/Linux while passing the validated `targetLang` to providers).
    - Parameterize `computeModelHash` / `TranslationCache` with an explicit discriminated cache-key input (never hardcoding `PROMPT_VERSION` inside `src/storage/` so `openai-compatible.ts` remains the single source of truth for `OPENAI_PROMPT_VERSION` while keeping `src/storage/` acyclic from `src/translate/`):
      ```ts
      export type TranslationCacheKeyInput =
        | { readonly provider: 'openai'; readonly normalizedBaseUrl: string; readonly modelId: string; readonly promptVersion: string }
        | { readonly provider: 'google-gtx' | 'deepl' };

      export interface TranslationCacheOptions {
        readonly addonDataDir: string;
        readonly gameDir: string;
        readonly targetLang: string;
        readonly keyInput: TranslationCacheKeyInput;
        readonly writeAtomicFn?: typeof writeFileAtomic; // defaults to writeFileAtomic from atomic-fs.ts
        readonly flushMinIntervalMs?: number;     // default: 10_000; must be finite >= 0
        readonly flushMinDirtyEntries?: number;   // default: 250; must be finite integer >= 1
        readonly nowFn?: () => number;            // default: () => performance.now()
        readonly warnFn?: (message: string) => void;
      }

      export function computeModelHash(input: TranslationCacheKeyInput): string;
      ```
      returning `'default'` for `google-gtx`/`deepl`, or `sha256(`${input.normalizedBaseUrl}|${input.modelId}|${input.promptVersion}`).slice(0, 12)` for `openai`.
  - Back in-memory entries with `Map<string, string>` (preventing `Object.prototype` collisions on legitimate game strings such as `"toString"`, `"valueOf"`, `"hasOwnProperty"`), serialize via `Object.create(null)` inside `{ schemaVersion: 1, entries }`, and reject/strip `__proto__`, `constructor`, `prototype` at JSON load/save boundaries.
  - On `TranslationCache` load & corrupt-file quarantine: keep the `assertContainedPath` + `fs.readFile` I/O stage strictly separate from the JSON-parse/envelope-validation quarantine `catch` scope. Treat ONLY `ENOENT` on `addonDataDir` or `safeCachePath` as an empty fresh cache, validate `const safeCachePath = await assertContainedPath(addonDataDir, cachePath)` BEFORE `fs.readFile(safeCachePath)`, and propagate any `assertContainedPath` rejection or non-`ENOENT` I/O error (`EACCES`, `EISDIR`, `ENOTDIR`) directly without quarantining or falling back to an empty cache. Validate the full cache envelope shape on load (`schemaVersion === 1`, plain-object `entries`, all values strings), running corrupt-file quarantine ONLY after `fs.readFile(safeCachePath)` succeeds and fails JSON/envelope validation, validating `const safeQuarantinePath = await assertContainedPath(addonDataDir, `${safeCachePath}.corrupt.${timestamp}.bak`)` BEFORE `fs.rename(safeCachePath, safeQuarantinePath)` before starting fresh; when quarantining, emit a concise warning via `try { this.warnFn?.(...); } catch {}` (non-blocking telemetry) naming the cache filename basename (never full host path or `addonDataDir`) and failure kind (`JSON parse error` vs `invalid cache envelope`).
  - Validate throttling options at `TranslationCache` constructor ingress (`flushMinIntervalMs` finite `>= 0`, default `10_000`; `flushMinDirtyEntries` finite integer `>= 1`, default `250`, throwing `RangeError` otherwise), default `nowFn` to `() => performance.now()` (monotonic clock, immune to NTP/DST wall-clock backward jumps), initialize `private dirtyEntriesSinceFlush = 0` and `private lastFlushCompletedAt = this.nowFn()` in the constructor, and reset `this.lastFlushCompletedAt = this.nowFn()` upon `load()` completion. Increment `this.dirtyEntriesSinceFlush += 1` inside `set()`.
  - Decouple single-snapshot persistence (`private writeSingleSnapshot(): Promise<void>`) from unconditional multi-pass draining (`flush()` and `waitForIdle()`) so `scheduleFlush()` executes at most **one** atomic snapshot write per threshold crossing (`flushMinDirtyEntries = 250` or `flushMinIntervalMs = 10_000`) instead of looping in `while (this.dirty)` whenever concurrent workers call `set()` during an in-flight `writeAtomicFn` call. Before `await this.writeAtomicFn(...)`, capture `const flushedCount = this.dirtyEntriesSinceFlush; this.dirtyEntriesSinceFlush = 0; this.dirty = false;`; filter forbidden keys (`__proto__`, `constructor`, `prototype`) into `Object.create(null)`; update `this.lastFlushCompletedAt = this.nowFn()` strictly after a successful write (never in `finally` on error); in `catch` restore additively (`this.dirty = true; this.dirtyEntriesSinceFlush += flushedCount;`) so concurrent `set()` increments made while `writeAtomicFn` was in flight are never lost; and clear `this.inFlightFlush = null` in `finally`. Call `fs.mkdir(this.addonDataDir, { recursive: true })` before `const safeCachePath = await assertContainedPath(this.addonDataDir, this.cachePath)` and `fs.mkdir(path.dirname(safeCachePath), { recursive: true })` before persisting via `writeAtomicFn(safeCachePath, ...)` (defaulting to `writeFileAtomic`). Keep `flush(): Promise<void>` and `waitForIdle(): Promise<void>` as unconditional single-flight drains while `scheduleFlush(): void` invokes `writeSingleSnapshot()` directly:
    ```ts
    private writeSingleSnapshot(): Promise<void> {
      if (this.inFlightFlush) return this.inFlightFlush;
      if (!this.dirty) return Promise.resolve();

      const run = (async () => {
        const flushedCount = this.dirtyEntriesSinceFlush;
        this.dirtyEntriesSinceFlush = 0;
        this.dirty = false;
        try {
          await fs.mkdir(this.addonDataDir, { recursive: true });
          const safeCachePath = await assertContainedPath(this.addonDataDir, this.cachePath);
          await fs.mkdir(path.dirname(safeCachePath), { recursive: true });
          const entries = Object.create(null) as Record<string, string>;
          for (const [k, v] of this.entries) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            entries[k] = v;
          }
          await this.writeAtomicFn(
            safeCachePath,
            JSON.stringify({ schemaVersion: 1, entries })
          );
          this.lastFlushCompletedAt = this.nowFn();
        } catch (err) {
          this.dirty = true;
          this.dirtyEntriesSinceFlush += flushedCount;
          throw err;
        }
      })().finally(() => {
        if (this.inFlightFlush === run) {
          this.inFlightFlush = null;
        }
      });

      this.inFlightFlush = run;
      return run;
    }

    async flush(): Promise<void> {
      while (this.inFlightFlush || this.dirty) {
        await (this.inFlightFlush ?? this.writeSingleSnapshot());
      }
    }

    scheduleFlush(): void {
      if (!this.dirty || this.inFlightFlush) return;
      const elapsed = this.nowFn() - this.lastFlushCompletedAt;
      if (
        this.dirtyEntriesSinceFlush >= this.flushMinDirtyEntries ||
        elapsed >= this.flushMinIntervalMs
      ) {
        void this.writeSingleSnapshot().catch(() => {});
      }
    }

    async waitForIdle(): Promise<void> {
      await this.flush();
    }
    ```
    so concurrent `set()` + `flush()` interleavings and failed background writes (which restored `this.dirty = true`) are deterministically drained by `flush()` / `waitForIdle()`, and persistent write failures reject immediately instead of resolving silently. Do **NOT** pass the task cancellation `AbortSignal` into `TranslationCache`'s `writeAtomicFn` call so `SIGINT`/`SIGTERM` graceful shutdown flushes complete atomically before `waitForIdle()` resolves.
  - Define and export `clearCache` with an explicit `addonDataDir: string` parameter and strict Discriminated Union:
    ```ts
    export type ClearCacheOptions =
      | { readonly scope: 'this-game'; readonly gameDir: string; readonly signal?: AbortSignal }
      | { readonly scope: 'all'; readonly signal?: AbortSignal };

    export function clearCache(
      addonDataDir: string,
      options: ClearCacheOptions
    ): Promise<void>;
    ```
    With `<gameHash>` partitioning, `scope: 'this-game'` removes `<addonDataDir>/cache/<gameHash>/` in $O(1)$ without mutating other games' caches, `scope: 'all'` removes `<addonDataDir>/cache/`, and `clearCache` enforces `AbortSignal` checkpoints and `assertContainedPath(addonDataDir, ...)` before deleting:
    ```ts
    options.signal?.throwIfAborted();
    try {
      await fs.stat(addonDataDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const rawTarget =
      options.scope === 'this-game'
        ? path.join(addonDataDir, 'cache', computeGameHash(options.gameDir))
        : path.join(addonDataDir, 'cache');
    const safeTarget = await assertContainedPath(addonDataDir, rawTarget);
    options.signal?.throwIfAborted();
    await fs.rm(safeTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    ```

- [ ] 4. **Storage Fault-Injection, Concurrency & Integrity Tests**:
  - **Files:** **[NEW]** `tests/backup-store.test.ts`, **[NEW]** `tests/translation-cache.test.ts`
  - Both test files MUST pass isolated per-test temp `addonDataDir` paths (cleaned up in `afterEach`/`finally`) without setting `process.env.YUMESHELF_ADDON_DATA_DIR`.
  - `tests/backup-store.test.ts`: include a scoped `describe('cancellableSleep', ...)` block using `import { getEventListeners } from 'node:events'` and `vi.useFakeTimers()` (restoring `vi.useRealTimers()` in `afterEach` so real-FS tests in `backup-store.test.ts` are unaffected) verifying: (a) invoking `cancellableSleep(10, controller.signal)` 15 consecutive times and advancing timers leaves `getEventListeners(controller.signal, 'abort').length === 0` (zero leaked `'abort'` listeners), (b) aborting mid-sleep rejects immediately with an abort error while leaving `getEventListeners(controller.signal, 'abort').length === 0` and `vi.getTimerCount() === 0`, (c) passing an already-aborted `AbortSignal` rejects immediately with `vi.getTimerCount() === 0`, (d) `cancellableSleep(0, controller.signal)` resolves immediately with `vi.getTimerCount() === 0` and `getEventListeners(controller.signal, 'abort').length === 0`, and (e) `cancellableSleep(-1, controller.signal)`, `cancellableSleep(Number.NaN, controller.signal)`, `cancellableSleep(Number.POSITIVE_INFINITY, controller.signal)`, and `cancellableSleep(2_147_483_648, controller.signal)` each reject with `RangeError` while leaving `vi.getTimerCount() === 0` and `getEventListeners(controller.signal, 'abort').length === 0`; plus verify first-run backup creation returning `BackupReadyResult` (including when `addonDataDir` does not yet exist), `manifest.json` contains `gameHash` and zero raw `gameDir` substrings, immutability across repeated runs, deterministic non-`ENOENT` (`EISDIR`) probe rejection (pre-creating a directory at `<addonDataDir>/backups/<gameHash>/manifest.json` and asserting `ensureBackup` rejects with `BackupIntegrityError` without overwriting `manifest.json` or mutating `gameDir`), `<addonDataDir>/backups` directory symlink/junction escape rejection (creating `process.platform === 'win32' ? 'junction' : 'dir'` pointing to an external temp `<externalDir>` cleaned up in `afterEach`/`finally`: (a) seeding `<externalDir>/<gameHash>/manifest.json` with malformed JSON `"{corrupt"` for `restoreBackup` and existing-backup `ensureBackup` assertions and asserting the thrown `BackupIntegrityError` originates from containment/symlink rejection rather than `ENOENT` or `SyntaxError` (`!(err.cause instanceof SyntaxError)` and message/cause indicates containment/symlink rejection), and (b) testing first-run `ensureBackup` against an empty `<externalDir>` asserting it rejects with `BackupIntegrityError`, creates zero files or subdirectories inside `<externalDir>`, and performs zero `gameDir` mutations), corrupted existing backup aborting `ensureBackup` with `BackupIntegrityError` before mutation, existing valid `manifest.json` with `layout: 'www/data'` when `ensureBackup` is invoked with `layout: 'data'` rejecting with `BackupIntegrityError` (verifying `manifest.layout === layout` independently of `parseBackupManifestV1`), `parseBackupManifestV1` throwing `BackupIntegrityError` with zero `gameDir` mutations on BOTH `ensureBackup` and `restoreBackup` when `manifest.json` has truncated/invalid JSON, an invalid `layout` (e.g., `"img"`), mismatched `gameHash`, empty `files: {}`, `__proto__` key, or tampered/traversal `relPath` keys (`"../package.json"`, `"..\\escape.json"`, `"sub/System.json"`, `"."`, `"evil.js"` — plus first-run `ensureBackup` rejecting non-whitelisted `targetFiles`), `restoreBackup` mapping missing `addonDataDir` or `backupFilesDir` (`ENOENT`) to `BackupIntegrityError`, rejecting a `gameDir/<layout>` symlink (created via `process.platform === 'win32' ? 'junction' : 'dir'`) pointing outside `gameDir` with zero mutations to the symlink target, cleanly recreating a deleted `gameDir/<layout>` directory on valid restore, and returning `RestoreBackupResult` (`{ restoredFiles, layout }`) on success, pre-restore SHA-256 corruption abort (zero partial writes to `gameDir`), `AbortSignal` entry & deterministic mid-loop cancellation (passing an already-aborted `AbortSignal` and injecting a `readFileFn` wrapper that lets file #1 succeed, calls `controller.abort()` on file #2, and delegates to real `fs.readFile(srcPath, opts)` with zero timers across `ensureBackup` first-run, `ensureBackup` existing-backup verification, and `restoreBackup` pre-mutation verification, asserting rejection with an abort error where `!(err instanceof BackupIntegrityError)`, zero `gameDir` mutations, and zero partial `manifest.json` commits), transient `EBUSY`/`EPERM` rename retry recovery via injected `renameFn`/`sleepFn`, and unique `.tmp` cleanup on failure/`AbortSignal`.
  - `tests/translation-cache.test.ts`: verify `computeModelHash` produces distinct hashes and cache file paths when `promptVersion` changes (`'v1'` vs `'v2'`), `targetLang` ingress validation rejects `"../en"`, `"a"`, and 17-character strings at `TranslationCache` construction while `"zh-CN"` and `"zh-cn"` map to the identical lowercase cache filename (`...-zh-cn.json`), `<addonDataDir>/cache` directory symlink/junction escape rejection (creating `process.platform === 'win32' ? 'junction' : 'dir'` pointing to an external temp `<externalDir>` cleaned up in `afterEach`/`finally`, seeded with both `<externalDir>/<gameHash>/sentinel.txt` AND a malformed JSON file at the exact target cache filename `<externalDir>/<gameHash>/<provider>-<modelHash>-<safeTargetLang>.json`; asserting `clearCache(addonDataDir, { scope: 'this-game', gameDir })`, `clearCache(addonDataDir, { scope: 'all' })`, and `TranslationCache.load()` all reject while both external files remain intact on disk with zero `.corrupt.*.bak` siblings created), `scheduleFlush()` throttling & constructor ingress bounds (using injected `writeAtomicFn` + `nowFn`: (a) invalid `flushMinIntervalMs` (`-1`, `NaN`) or `flushMinDirtyEntries` (`0`, `-5`, `1.5`, `NaN`) reject with `RangeError` at construction; (b) calling `set()` + `scheduleFlush()` across `< flushMinDirtyEntries` items within `< flushMinIntervalMs` triggers `0` mid-run disk writes; (c) crossing either `flushMinDirtyEntries` or `flushMinIntervalMs` triggers a single flush; (d) observable `dirtyEntriesSinceFlush` additive rollback via public `scheduleFlush()` with `flushMinDirtyEntries: 3`, `flushMinIntervalMs: 60_000`, frozen `nowFn` — call `set()` twice, capture `const firstFlush = cache.flush()` whose `writeAtomicFn` pauses on a deferred promise, call `set()` once more in-flight, reject the deferred write and `await firstFlush.catch(() => {})`, then call `scheduleFlush()` and assert `writeAtomicFn` is invoked immediately because `1 + 2 = 3 >= 3`; and (e) `waitForIdle()` unconditionally flushes remaining dirty entries even below both thresholds; and (f) single-snapshot `scheduleFlush()` non-reentry under concurrent writes (with `flushMinDirtyEntries: 2`, `flushMinIntervalMs: 60_000`, `const nowFn = vi.fn(() => 0)`, and an injected `writeAtomicFn` spy whose call #1 resolves a `write1Started` deferred promise upon entry before awaiting a `write1Gate` deferred promise — call `cache.set('k1', 'v1')`, `cache.set('k2', 'v2')`, and `cache.scheduleFlush()`, await `write1Started`, then call `cache.set('k3', 'v3')` while write #1 is actively in flight leaving `dirty === true` with `dirtyEntriesSinceFlush === 1 < 2`, resolve `write1Gate` and yield a macrotask tick (`await new Promise<void>((resolve) => setImmediate(resolve))` so `.finally(() => { this.inFlightFlush = null; })` settles deterministically on Node 22), record `const nowCallsBefore = nowFn.mock.calls.length`, invoke `cache.scheduleFlush()`, and assert BOTH `expect(nowFn).toHaveBeenCalledTimes(nowCallsBefore + 1)` proving `inFlightFlush` settled to `null` rather than spinning in `while (this.dirty)` AND `expect(writeAtomicFn).toHaveBeenCalledTimes(1)` with call #1's parsed `entries` equal to `{ k1: 'v1', k2: 'v2' }`; finally call `await cache.waitForIdle()` and assert `expect(writeAtomicFn).toHaveBeenCalledTimes(2)` with call #2's parsed `entries` equal to `{ k1: 'v1', k2: 'v2', k3: 'v3' }`)), deterministic cross-platform non-`ENOENT` (`EISDIR`) I/O error propagation on `TranslationCache.load()` (pre-create a directory at the exact target cache file path via `await fs.mkdir(expectedCacheFilePath, { recursive: true })` under `<addonDataDir>/cache/<gameHash>/`, assert `await expect(cache.load()).rejects.toMatchObject({ code: 'EISDIR' })` propagating outside the quarantine `catch` scope without falling back to an empty cache, and assert `(await fs.stat(expectedCacheFilePath)).isDirectory()` remains `true` with zero `.corrupt.*.bak` sibling files created in `path.dirname(expectedCacheFilePath)`), dirty-flag rollback & `waitForIdle()` drain recovery (injecting a `writeAtomicFn` that rejects once with `ENOSPC`/`EBUSY` on the first flush and delegates to real `writeFileAtomic` on the subsequent drain, awaiting settlement of the suppressed first failed flush via `await cache.flush().catch(() => {})` before verifying `inFlightFlush` is cleared, `this.dirty` was restored, and `await cache.waitForIdle()` persists all pending entries cleanly — and that a persistently rejecting `writeAtomicFn` causes `await cache.waitForIdle()` to reject), concurrent overlapping `set()` + `flush()` calls leave 100% of entries on disk with zero leftover `.tmp` files (including when `addonDataDir` does not yet exist), legitimate keys `"toString"`, `"valueOf"`, `"hasOwnProperty"` round-trip intact while `__proto__`, `constructor`, `prototype` are rejected/stripped, malformed envelope shapes and `SyntaxError` files are quarantined cleanly while invoking `warnFn` with the cache basename and failure kind (`JSON parse error` vs `invalid cache envelope`) and asserting `expect(warnMsg).not.toContain(addonDataDir)` (and verifying a throwing `warnFn` never aborts recovery), incremental resume works across restarts, `clearCache(addonDataDir, { scope: 'this-game', gameDir: gameA })` deletes only `gameA`'s cache while preserving `gameB`'s cache, `scope: 'all'` clears both, `clearCache` on a missing `addonDataDir` succeeds as a clean no-op, and passing an already-aborted `AbortSignal` to `clearCache(addonDataDir, { scope: 'this-game', gameDir, signal })` rejects with abort while leaving existing cache files intact on disk.

## Acceptance Criteria
- [ ] All storage entrypoints (`ensureBackup`, `restoreBackup`, `TranslationCache`, `clearCache`) accept `addonDataDir: string` explicitly (zero `process.env.YUMESHELF_ADDON_DATA_DIR` reads in `src/storage/*`), with write-creating entrypoints creating missing `addonDataDir` roots before `assertContainedPath`, `restoreBackup` mapping missing `addonDataDir`/`backupFilesDir` to `BackupIntegrityError`, and `clearCache` treating missing `addonDataDir` as a clean no-op.
- [ ] First-run `ensureBackup` rejects empty `targetFiles`, validates `isWhitelistedRpgmDataFile` on every `targetFiles` entry, anchors `manifest.json` via `assertContainedPath(addonDataDir, manifestPath)`, and snapshots all whitelisted JSONs via single-buffer hash-and-write under anchored `<addonDataDir>/backups/<gameHash>/` storing `gameHash` (zero raw host `gameDir` paths) in `manifest.json`; subsequent runs validate `assertContainedPath(addonDataDir, manifestPath)` before reading `manifest.json`, treat only `ENOENT` as first-run creation (verified with non-`ENOENT` `EISDIR` probe rejection), parse `manifest.json` via `parseBackupManifestV1`, enforce two-step root anchoring (`addonDataDir -> backupFilesDir -> file` and `gameDir -> gameDir/<layout> -> file`), and verify both `buf.length === entry.size` and full SHA-256 integrity without overwriting the original snapshot (throwing `BackupIntegrityError` on corruption or symlink escape), returning `BackupReadyResult`; both `ensureBackup` and `restoreBackup` enforce `signal?.throwIfAborted()`, forward `{ signal }` to `readFileFn`/`writeFileAtomic` during verification/snapshot phases (keeping `restoreBackup`'s post-verification restore loop un-aborted), rethrow `AbortError` before `BackupIntegrityError` catch wrapping, and accept optional `deps.readFileFn` (verified via pre-aborted and deterministic zero-timer mid-loop abort tests with zero `gameDir` mutations and zero partial `manifest.json`).
- [ ] `restoreBackup` validates `assertContainedPath(addonDataDir, manifestPath)` before reading `manifest.json`, parses `manifest.json` via `parseBackupManifestV1` (rejecting corrupt JSON, invalid `layout`, mismatched `gameHash`, empty `files`, prototype-pollution keys, and non-whitelisted/traversal `relPath` keys symmetrically across OSes with `BackupIntegrityError`), enforces two-step root anchoring (rejecting symlinked `<addonDataDir>/backups` and `gameDir/<layout>` escapes), verifies every backup file's containment, `buf.length === entry.size`, and SHA-256 before writing a single byte to `gameDir`, recreates a deleted `gameDir/<layout>` safely after verification, restores byte-identical originals via atomic sibling replacement, and returns `RestoreBackupResult` (`{ restoredFiles, layout }`).
- [ ] `src/utils/sleep.ts` exports `MAX_SLEEP_MS = 2_147_483_647` and `cancellableSleep` (enforcing `[0, MAX_SLEEP_MS]` bounds, immediate pre-aborted/`ms === 0` short-circuits, timer clearance on abort, and `'abort'` listener removal on normal completion, verified under scoped `vi.useFakeTimers()` with `getEventListeners`), and `writeFileAtomic` defaults `options.sleepFn` to `cancellableSleep`, uses unique per-write sibling temp filenames, supports injectable `renameFn`/`sleepFn`, retries transient `EBUSY`/`EPERM` errors, and cleans up `.tmp` files on error or `AbortSignal`.
- [ ] `TranslationCache` accepts `TranslationCacheOptions` (including optional `writeAtomicFn`, `flushMinIntervalMs`, `flushMinDirtyEntries`, `nowFn` defaulting to `() => performance.now()`, and `warnFn`), validates throttling bounds (`RangeError` on invalid values) and `targetLang`, partitions files under `<addonDataDir>/cache/<gameHash>/`, parameterizes `computeModelHash` via `TranslationCacheKeyInput` (distinct hashes for differing `promptVersion`), uses `Map<string, string>` backing, enforces `assertContainedPath(addonDataDir, ...)` before `load()`, quarantine `fs.rename`, and `flush()` (propagating containment and non-`ENOENT` I/O errors outside the quarantine `catch` scope, verified with a deterministic `EISDIR` directory collision test asserting `{ code: 'EISDIR' }` rejection and zero `.corrupt.*.bak` sibling files), quarantines corrupt JSON and malformed envelopes while emitting a non-blocking basename-only warning via `warnFn` (verified not to contain `addonDataDir`), decouples single-snapshot persistence (`writeSingleSnapshot()` filtering forbidden keys into `Object.create(null)`, with additive `dirtyEntriesSinceFlush` rollback on write error and post-write `lastFlushCompletedAt` update decoupled from cancellation `AbortSignal`) from unconditional single-flight draining (`flush()` / `waitForIdle()` via `while (this.inFlightFlush || this.dirty) { await (this.inFlightFlush ?? this.writeSingleSnapshot()); }`), provides throttled `scheduleFlush()` invoking `writeSingleSnapshot()` at most once per threshold crossing (verified for `0` mid-run writes below thresholds, threshold firing, additive rollback, and deterministic single-snapshot non-reentry under in-flight `set()` via `write1Started`/`write1Gate`/`vi.fn(() => 0)` `nowFn` recheck and concrete write #1/#2 `entries` payload assertions), and supports `ClearCacheOptions` (`'this-game' | 'all'`) enforcing `options.signal?.throwIfAborted()` (verified with an already-aborted signal leaving cache files intact) and `assertContainedPath(addonDataDir, ...)` before `fs.rm(..., { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })`.
- [ ] Execute automated verification command: `pnpm test && pnpm run typecheck`.

## Verification Command
```bash
pnpm test && pnpm run typecheck
```
