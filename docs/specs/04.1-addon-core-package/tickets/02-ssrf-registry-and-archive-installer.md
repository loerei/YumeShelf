# 02 - SSRF Validator, Remote Registry, Installed Index & Hardened Archive Installer

## Epic
PRD: Headless Add-on Core & Runtime Engine (Epic 04.1)

## Status
planned

## Blocked by
- `01` - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **SSRF Socket, URL Validator & `safeFetch` Helper**:
  - **Files:** **[NEW]** [ssrf-validator.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/ssrf-validator.ts)
  - Implement `SSRFValidator` with injectable `dnsResolver`, rejecting non-`https:` protocol downgrades and private/loopback/link-local/reserved IPv4, IPv6, and IPv4-mapped IPv6 ranges (`0.0.0.0/8`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `::ffff:0:0/96`, etc.) by throwing `AddonError('SSRF_BLOCKED', ...)` (preserving `{ cause: err }` and structured `details` `{ operation, hostname }` when wrapping DNS lookup or URL parse failures).
  - Export concrete default timeout constant `DEFAULT_FETCH_TIMEOUT_MS = 30_000` (re-exported from `src/index.ts`) and a shared `safeFetch(url, options)` helper (re-exported from `src/index.ts`) used by both `AddonRegistryClient` and `AddonInstaller` that:
    - Calls `await ssrfValidator.validateUrl(currentUrl)` before every request.
    - Defaults `timeoutMs` to `DEFAULT_FETCH_TIMEOUT_MS` whenever `options.timeoutMs` is omitted, validates `Number.isFinite(timeoutMs) && timeoutMs > 0` (throwing `RangeError` or `AddonError` immediately if invalid), and shares a single combined `AbortSignal` (caller `signal` + overall `timeoutMs` deadline scoped strictly to the connection, redirect chain, and response-headers phase) across the entire redirect chain, checking `signal?.throwIfAborted()` before each hop and cleaning up timers and caller `AbortSignal` listeners in `finally`.
    - Passes `redirect: 'manual'` to `fetchFn` so Node's `fetch` never silently follows `3xx` redirects.
    - On `301`/`302`/`303`/`307`/`308` responses, cancels the `3xx` response body (`await response.body?.cancel().catch(() => {})`), resolves the `Location` header against `currentUrl`, enforces a bounded redirect cap (`maxRedirects = 5`, throwing `AddonError('SSRF_BLOCKED', ...)` on excess or missing `Location`), and re-validates every hop via `ssrfValidator.validateUrl(nextUrl)` before issuing the next `fetchFn` call.
- [ ] 2. **Remote Registry Client, Offline Cache & Installed Index (`installed.json`)**:
  - **Files:** **[NEW]** [registry.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/registry.ts), **[NEW]** [installed-store.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/installed-store.ts)
  - Export `DEFAULT_ADDON_REGISTRY_URL = 'https://raw.githubusercontent.com/yumeshelf/addon-registry/main/registry.json'` and an explicit opt-in helper `resolveRegistryUrlFromEnv(env?: Readonly<Record<string, string | undefined>>): string` (zero implicit `process.env` reads inside `AddonRegistryClient` or module initialization).
  - Inject `IAddonFileSystem` (defaulting to `NodeAddonFileSystem`), `fetchFn`, and `RegistryClientOptions` (`{ registryUrl?: string; ssrfValidator?: SSRFValidator; timeoutMs?: number; maxResponseBytes?: number; signal?: AbortSignal; readonly nowFn?: () => number; readonly logger?: AddonLogger }`, default `timeoutMs = DEFAULT_FETCH_TIMEOUT_MS`, `maxResponseBytes = 10 * 1024 * 1024`, `nowFn = Date.now`, `logger = NOOP_LOGGER`). Validate that any supplied `timeoutMs` or `maxResponseBytes` satisfies `Number.isFinite(value) && value > 0` (throwing `RangeError` or `AddonError` immediately if invalid). Create a single end-to-end deadline `AbortController` (combining caller `signal` + `setTimeout(..., timeoutMs)` with `.unref?.()`) BEFORE calling `safeFetch(...)`, forward both `timeoutMs` and `signal: combinedSignal` to `safeFetch(url, { ..., timeoutMs, signal: combinedSignal })`, check `if (!response.ok)` immediately after `safeFetch(...)` (canceling `await response.body?.cancel().catch(() => {})` and throwing `AddonError('REGISTRY_FETCH_FAILED', ..., { operation, status: response.status })`), read response streams incrementally via `response.body.getReader()` in `try/finally` with an `abort` listener on `combinedSignal` (cleaned up in `finally`) invoking `reader.cancel(combinedSignal.reason).catch(() => {})` so a mid-stream stalled `reader.read()` unblocks immediately on timeout (canceling reader on early exit/limit-exceeded, always calling `reader.releaseLock()`, handling `response.body === null` cleanly, and aborting with `AddonError('REGISTRY_FETCH_FAILED', ..., { operation }, { cause: err })` when `Content-Length` or streamed bytes exceed `maxResponseBytes`), and clear the deadline timer + caller `AbortSignal` listener in the outer `finally` block only **after** body reading finishes or aborts (attaching `.catch(() => {})` to any raced underlying promise).
  - Fetch, parse via `parseAddonManifest`, and persist `{ schemaVersion: 1, lastSyncedAt, addons }` atomically via `IAddonFileSystem.writeFileAtomic`, falling back cleanly to cached registry when offline (logging `warn` via `safeLog` with sanitized host/error message) or throwing `AddonError('REGISTRY_FETCH_FAILED', ..., { operation }, { cause: err })` when no cache exists. When loading cached `addons.json`: (a) if it fails `JSON.parse` (`SyntaxError`) or structural envelope validation (non-object root, missing/non-integer `schemaVersion`, non-array `addons`), quarantine via `IAddonFileSystem.rename(cachePath, \`${cachePath}.corrupt.${nowFn()}\`)` (ignoring `ENOENT` if already moved, propagating other errors with `cause`), log `warn` via `safeLog`, and treat cache as absent; (b) if structurally valid with unsupported future integer `schemaVersion > 1`, throw immediately without renaming or overwriting.
  - Implement `InstalledAddonStore` injecting `IAddonFileSystem` and `InstalledAddonStoreOptions` (`{ readonly nowFn?: () => number; readonly logger?: AddonLogger }` defaulting to `Date.now` and `NOOP_LOGGER`), persisting the canonical versioned envelope:
    ```ts
    export interface InstalledAddonsEnvelope {
      readonly schemaVersion: 1;
      readonly addons: readonly InstalledAddonRecord[];
    }
    ```
    atomically via `IAddonFileSystem.writeFileAtomic` with `installedAt` (sorted ascending earliest -> latest), global `pinned: boolean`, `autoUpdate: boolean`, `version`, and `selectedVariant`. Serialize all mutating operations (`upsert`, `remove`, `setPinned`, `setAutoUpdate`, etc.) through an internal per-instance promise-chain mutex (`private mutationQueue: Promise<void> = Promise.resolve();`) so read -> modify -> `writeFileAtomic` executes strictly sequentially across `await` boundaries while ensuring a rejected mutation never poisons subsequent queued mutations (`this.mutationQueue = run.then(() => undefined, () => undefined)`). Use `Object.create(null)` or `Map` and reject `__proto__`, `constructor`, and `prototype` keys symmetrically with `parseAddonManifest`. On load: (a) quarantine `SyntaxError` or structurally malformed envelopes to `${installedPath}.corrupt.${nowFn()}` (ignoring `ENOENT` on `rename`, propagating other errors with `cause`), log `warn` via `safeLog`, and initialize `{ schemaVersion: 1, addons: [] }`; (b) reject structurally valid envelopes with unsupported future integer `schemaVersion > 1` by throwing immediately without renaming or overwriting.
- [ ] 3. **Hardened Zero-Dep Zip Extractor**:
  - **Files:** **[NEW]** [zip-extractor.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/zip-extractor.ts)
  - Inject `IAddonFileSystem` and `ZipExtractorOptions` (`{ maxUncompressedBytes?: number; maxEntries?: number; maxCompressionRatio?: number; signal?: AbortSignal }`, exported defaults: `2 * 1024 ** 3`, `10_000`, `100`). Validate that any supplied numeric ceiling satisfies `Number.isFinite(value) && value > 0` (throwing `RangeError` or `AddonError` immediately if invalid) and clean up `AbortSignal` listeners in `finally` blocks.
  - Implement in-package with zero third-party dependencies using bounded range reads and streaming decompression (never calling `IAddonFileSystem.readFile()` on the archive path): call `const { size: archiveSize } = await fs.stat(archivePath)` for bounds checking; read only the EOCD tail (`min(archiveSize, 65_557)` bytes), validate `cdSize <= MAX_CENTRAL_DIRECTORY_BYTES` (`64 * 1024 * 1024`, throwing `AddonError('ARCHIVE_LIMIT_EXCEEDED', ...)` if exceeded) before reading the Central Directory (`cdOffset`, `cdSize`), and read each entry's Local File Header (`30 + fileNameLen + extraLen` bytes) via `fs.readRange(...)`, verifying `buf.length === expectedLength` on every Central Directory and Local File Header range read (rejecting short/truncated reads with `AddonError`); verify the EOCD signature and exact Central Directory entry count/bounds post-loop (rejecting truncated tables), bounds-check all EOCD, Central Directory, and Local File Header offsets/lengths against `0 <= offset`, `offset + len <= archiveSize`, and `Number.MAX_SAFE_INTEGER`, reject raw `0x00` null bytes in entry filenames prior to UTF-8 decoding, support compression methods `0` (STORE) and `8` (DEFLATE via `node:zlib` `createInflateRaw`) while rejecting unsupported methods with `AddonError`.
  - Check `signal?.throwIfAborted()` at the start of each entry iteration in the extraction loop (in addition to forwarding `{ signal }` to `pipeline(...)`). Enforce Zip-Slip path containment (normalizing backslashes `\` to `/` before containment checks so Windows-crafted traversal payloads are rejected uniformly across OSes), Windows DOS device name & NTFS ADS (`:`) rejection, and symlink/hardlink rejection (`AddonError('ARCHIVE_SECURITY_VIOLATION', ...)`), plus Zip-Bomb bounds (`AddonError('ARCHIVE_LIMIT_EXCEEDED', ...)`) measured against actual emitted bytes (not header-declared `uncompressedSize`). For each file entry, stream the compressed payload via `fs.createReadStream(archivePath, { start: dataStart, end: dataEnd - 1 })` (or `Readable.from([])` when `compressedSize === 0`) directly into `createInflateRaw()` (for DEFLATE) or passthrough (for STORE) -> byte-counting `Transform` (enforcing `maxUncompressedBytes` cumulatively across **all** entries — both STORE and DEFLATE — and `maxCompressionRatio`, explicitly handling `compressedSize === 0` by allowing `actualUncompressedBytes === 0` for empty entries and rejecting `actualUncompressedBytes > 0` with `ARCHIVE_LIMIT_EXCEEDED`, with immediate `destroy(new AddonError('ARCHIVE_LIMIT_EXCEEDED', ...))` on overflow) -> `fs.createWriteStream(destPath)` via `pipeline(..., { signal })` from `node:stream/promises` instead of buffering archives or entries into RAM. Preserve `{ cause: err }` and structured `details` (`{ operation, entryName }`) when wrapping inflate or header parse failures into `AddonError`.
- [ ] 4. **Variant Resolver, Archive Installer & Local Archive Importer**:
  - **Files:** **[NEW]** [installer.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/installer.ts), **[MODIFY]** [src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Implement `AddonInstaller` injecting `IAddonFileSystem`, `ZipExtractor`, `InstalledAddonStore`, and `InstallerOptions`:
    ```ts
    export interface InstallerOptions {
      readonly fetchFn?: typeof fetch;
      readonly ssrfValidator?: SSRFValidator;
      readonly timeoutMs?: number;
      readonly maxDownloadBytes?: number;
      readonly signal?: AbortSignal;
      readonly logger?: AddonLogger;
    }
    ```
    (defaulting `fetchFn` to `globalThis.fetch` and forwarding it to `safeFetch(...)`, default `timeoutMs = DEFAULT_FETCH_TIMEOUT_MS`, `maxDownloadBytes = DEFAULT_MAX_UNCOMPRESSED_BYTES`, `logger = NOOP_LOGGER`, validating finite positive `timeoutMs`/`maxDownloadBytes`, routing remote downloads through `safeFetch` for connection/redirects/headers, checking `if (!response.ok)` immediately after `safeFetch(...)` (canceling `await response.body?.cancel().catch(() => {})` and throwing `AddonError` with `{ operation, status: response.status }`), and streaming chunks from `response.body.getReader()` directly to `fs.createWriteStream(stagingArchivePath)` with both a caller `AbortSignal` reader-cancellation listener (mirroring `AddonRegistryClient`, removed in `finally`) and a **rolling per-chunk inactivity timeout** (`inactivityTimeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS`, resetting a `.unref?.()` timer before each `reader.read()` and clearing it in `finally` on chunk receipt or loop exit; on inactivity timeout, canceling the reader via `await reader.cancel().catch(() => {})`, destroying `ws`, awaiting `finished(ws).catch(() => {})`, unlinking `stagingArchivePath`, and rejecting with a timeout error) and explicit backpressure via `once(ws, 'drain', { signal })` or `pipeline(..., { signal })` while updating `crypto.createHash('sha256')` incrementally per chunk:
    ```ts
    const onAbort = () => {
      reader.cancel(options.signal?.reason).catch(() => {});
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }
    try {
      // rolling per-chunk inactivity timeout + reader.read() loop
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    ```
    place `stagingArchivePath` **outside** `stagingDir` as a sibling file in `addonsDir` (e.g., `path.join(addonsDir, \`.staging_\${id}_\${ts}.zip\`)`) so `await this.fs.rename(stagingDir, targetDir)` can never move the downloaded archive into `targetDir`, AND unconditionally unlink `stagingArchivePath` in `finally` (`await this.fs.unlink(stagingArchivePath).catch(() => {})` after `await finished(ws).catch(() => {})` if the write stream is still open) on both success and failure; on `maxDownloadBytes` overflow, `AbortSignal` cancellation, or `CHECKSUM_MISMATCH`, call `ws.destroy()`, await stream closure via `await finished(ws).catch(() => {})` before calling `await fs.unlink(stagingArchivePath).catch(() => {})`, and clean up timers/listeners in `finally`).
  - Enforce `minAppVersion` check using the in-package SemVer 2.0.0 comparator (`AddonError('APP_VERSION_INCOMPATIBLE', ...)`), resolve matching `variants[]` asset for target `os`/`arch` (`AddonError('VARIANT_NOT_FOUND', ...)`), verify SHA-256 (`AddonError('CHECKSUM_MISMATCH', ...)`), and execute the cross-OS directory-swap protocol for both `AddonInstaller` and `LocalArchiveImporter`:
    - Perform extraction into `.staging_<id>_<ts>` inside `try { ... } finally { await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {}); }` so any error or `AbortSignal` cancellation deterministically removes `.staging_<id>_<ts>` (logging `warn` via `safeLog` on staging rollback).
    - Execute the transactional directory swap and post-commit cleanup so fresh installs clean up `targetDir` on store failure, secondary rollback errors never mask the root error, and post-commit `backupDir` cleanup runs outside the rollback `try/catch` (preserving `{ cause: err }` and `{ operation, addonId, version }` on wrapped `AddonError`s):
      ```ts
      let hasBackup = false;
      let swapped = false;
      try {
        if (await this.fs.exists(targetDir)) {
          await this.fs.rename(targetDir, backupDir);
          hasBackup = true;
        }
        await this.fs.rename(stagingDir, targetDir);
        swapped = true;
        await this.installedStore.upsert(record);
      } catch (err) {
        try {
          if (swapped) {
            await this.fs.rm(targetDir, { recursive: true, force: true });
          }
          if (hasBackup) {
            await this.fs.rename(backupDir, targetDir);
          }
        } catch (rollbackErr) {
          safeLog(this.logger, 'warn', 'Addon install rollback failed', () => ({
            operation: 'install.rollback',
            addonId: manifest.id,
            error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          }));
        }
        throw err;
      }
      // Post-commit best-effort cleanup outside rollback try/catch so transient EBUSY
      // on backupDir deletion never rolls back an already-committed store record.
      if (hasBackup) {
        await this.fs.rm(backupDir, { recursive: true, force: true }).catch((cleanupErr) => {
          safeLog(this.logger, 'warn', 'Post-commit backupDir cleanup failed', () => ({
            operation: 'install.cleanupBackup',
            addonId: manifest.id,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          }));
        });
      }
      ```
    - Support `LocalArchiveImporter` and `uninstall(id)`. In `uninstall(id)` (and staging/install path construction), validate `id` against `/^[a-z0-9][a-z0-9-]{1,63}$/` and assert resolved target containment inside `addonsDir` before calling `fs.rm(..., { recursive: true, force: true })` (throwing `AddonError('PATH_CONTAINMENT_VIOLATION' | 'MANIFEST_INVALID', ...)` on escape).
  - Export all public symbols (including `safeFetch`, `DEFAULT_FETCH_TIMEOUT_MS`, `InstalledAddonsEnvelope`, `InstalledAddonStoreOptions`) via explicit named exports in `src/index.ts`.
- [ ] 5. **Security & Installer Unit Test Suite**:
  - **Files:** **[NEW]** [ssrf-validator.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/ssrf-validator.test.ts), **[NEW]** [registry.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/registry.test.ts), **[NEW]** [installer.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/installer.test.ts)
  - Import all tested runtime symbols and types exclusively from `../src/index.ts`. Use `InMemoryAddonFileSystem`, inject a mock `fetchFn` via `InstallerOptions` / `RegistryClientOptions` (never monkey-patching `globalThis.fetch`), and inject an `SSRFValidator` with a deterministic stub `dnsResolver` (e.g., returning `93.184.216.34`) so all tests remain 100% offline.
  - Construct adversarial ZIP fixtures (Zip-Slip `../`, DOS device names `CON.txt`, NTFS ADS `file.txt:stream`, symlink external attributes `0o120000 << 16`, high-ratio deflate Zip-Bomb) via a small programmatic in-memory ZIP buffer helper rather than committing binary `.zip` blobs.
  - Assert typed `AddonError.code` values and preserved `err.cause` (on wrapped DNS, registry fetch, and filesystem errors) across all error paths: private/mapped/`0.0.0.0`/`::` IP blocking and `302` redirect SSRF / `maxRedirects` cap (`SSRF_BLOCKED`), default `DEFAULT_FETCH_TIMEOUT_MS` fake-timer abort when `timeoutMs` is omitted (`t.mock.timers` + `t.after(() => t.mock.timers.reset())`), `AddonRegistryClient` fake-timer mid-body stall abort (`fetchFn` resolves `200 OK` headers with a stalled `ReadableStream`, asserting `AddonError('REGISTRY_FETCH_FAILED', ...)` when advancing past `timeoutMs`), bounded response size rejection (`maxResponseBytes` / `maxDownloadBytes`), offline cache fallback, `resolveRegistryUrlFromEnv`, `schemaVersion: 1` envelope persistence, corrupt `addons.json`/`installed.json` quarantine (`*.corrupt.*` with `ENOENT` race safety) vs. future `schemaVersion > 1` fail-fast rejection without disk mutation, `InstalledAddonStore` concurrent `Promise.all([store.upsert(a), store.upsert(b)])` serialization (both records persist) + rejected-mutation queue-recovery test (one-shot failing `writeFileAtomic` followed by succeeding `upsert`), deterministic `installedAt` ascending order using injected `nowFn`, `pinned`/`autoUpdate` persistence, `minAppVersion` rejection (`APP_VERSION_INCOMPATIBLE`), variant selection (`VARIANT_NOT_FOUND`), Zip-Slip/DOS-name/symlink rejection (`ARCHIVE_SECURITY_VIOLATION`), injected low Zip-Bomb thresholds (`maxUncompressedBytes: 1024`, `ARCHIVE_LIMIT_EXCEEDED`), cumulative STORE (method `0`) `maxUncompressedBytes` rejection across multiple entries (`ARCHIVE_LIMIT_EXCEEDED`), `ZipExtractor` extracting without invoking `fs.readFile` on the `.zip` path (via a spy/wrapper on `InMemoryAddonFileSystem.readFile` that throws if called for `.zip`), already-aborted `AbortSignal` passed to `ZipExtractor.extract(...)` asserting `AbortError` and zero destination files written, invalid numeric option bound rejection, streaming download + incremental SHA-256 + streaming DEFLATE extraction via `createWriteStream` asserting that after a successful remote install `targetDir` contains only the extracted archive entries (no `.zip` archive file) and `addonsDir` contains zero leftover `.staging_*` files or directories, and asserting zero leftover `.staging_*` files on `maxDownloadBytes` overflow, `AbortSignal` cancellation, and `CHECKSUM_MISMATCH`, `AddonInstaller` fake-timer rolling per-chunk inactivity timeout tests (a stream emitting chunks every `20_000` ms across `> 30_000` ms total elapsed time completes without timing out; a stream stalling for `timeoutMs` without emitting a chunk aborts, cancels the reader, and leaves zero `.staging_*` files), `AddonInstaller` mid-stream caller `AbortSignal` cancellation test (`fetchFn` returns `200 OK` with a stalled `ReadableStream` and the caller aborts `options.signal` before `inactivityTimeoutMs` elapses, asserting `install()` rejects immediately with `AbortError`, cancels the reader, closes `ws`, and leaves zero `.staging_*` files in `addonsDir`), upgrading/reinstalling an already-installed add-on (clean target replacement with zero leftover `.staging_*`/`.backup_*` directories) plus rollback to previous version if swap or `InstalledAddonStore` persistence fails, fresh-install `InstalledAddonStore.upsert()` failure after swap removing `targetDir` (zero orphaned `targetDir`/`.staging_*`) and rethrowing the original store error, dual failure (`upsert()` + rollback `fs.rm(targetDir)` both throw) rethrowing the original store error (not masked by `rollbackErr`) and invoking `logger.warn`, post-commit `fs.rm(backupDir)` throwing `EBUSY` after `upsert()` succeeds resolving cleanly with the new version retained on disk and `logger.warn` invoked, mock `AddonLogger` receiving `warn` events on offline fallback/quarantine/rollback and throwing `AddonLogger` never aborting quarantine/rollback (asserting resulting `InMemoryAddonFileSystem` state), `uninstall('../escape')` rejection without calling `rm`, and local archive import.

## Acceptance Criteria
- [ ] `SSRFValidator` and `safeFetch` block `0.0.0.0/8`, `::/128`, loopback, RFC1918, link-local, CGNAT, and IPv4-mapped IPv6 addresses, protocol downgrades, `3xx` redirect SSRF hops (`redirect: 'manual'`), and redirect chains exceeding `maxRedirects` with `AddonError('SSRF_BLOCKED', ...)` (preserving `err.cause`), and default `timeoutMs` to `DEFAULT_FETCH_TIMEOUT_MS` (verified via fake timers).
- [ ] `AddonRegistryClient` accepts `registryUrl` and `logger` strictly via options (zero implicit `process.env` reads, zero `console.*`/`stdout`/`stderr`), exposes `resolveRegistryUrlFromEnv(env?)`, enforces an end-to-end `timeoutMs` deadline through body streaming (verified via fake-timer mid-body stall test) and `maxResponseBytes` streaming bounds, persists `{ schemaVersion: 1, ... }` offline cache atomically, quarantines corrupt cache files to `*.corrupt.*` (logging `warn` via non-blocking `safeLog`), and rejects unsupported future `schemaVersion > 1` without mutating disk.
- [ ] `InstalledAddonStore` serializes concurrent mutations via an internal non-poisoning promise-chain mutex (verified by overlapping `Promise.all` upserts and post-failure queue-recovery tests), persists `{ schemaVersion: 1, addons }` atomically with injectable `nowFn` for deterministic `installedAt` ordering, quarantines corrupt `installed.json` to `*.corrupt.*`, and rejects unsupported future `schemaVersion > 1` without mutating disk.
- [ ] `AddonInstaller` and `LocalArchiveImporter` stream downloads via `IAddonFileSystem.createWriteStream` with both a caller `AbortSignal` reader-cancellation listener (verified by a stalled-stream mid-body caller abort test rejecting immediately with `AbortError` before `inactivityTimeoutMs` elapses) and a rolling per-chunk inactivity timeout (verified via fake-timer active-chunk vs. stall tests), incremental SHA-256, and `finished(ws)` cleanup, reject add-ons whose `minAppVersion` exceeds `currentAppVersion`, resolve OS/arch variants, support fresh-install and upgrade/reinstall directory swap with non-masking rollback on swap/store failure and post-commit best-effort `backupDir` cleanup outside rollback `try/catch` (verified by fresh-install store-failure, dual-failure non-masking, and post-commit `EBUSY` tests) plus `targetDir` containing only extracted archive entries (no `.zip` archive file) and zero leftover `.staging_*` files or directories in `addonsDir` on success/overflow/`AbortSignal`/`CHECKSUM_MISMATCH`, validate `id` containment in `uninstall(id)`, preserve `err.cause`, and respect `timeoutMs`/`AbortSignal`.
- [ ] `ZipExtractor` (zero third-party dependencies, `fs.stat` + bounded `fs.readRange` with `MAX_CENTRAL_DIRECTORY_BYTES` & short-read verification + `fs.createReadStream` piped via `stream.pipeline(..., { signal })` into `createWriteStream` without calling `fs.readFile` on `.zip`) rejects Zip-Slip, DOS device filenames, NTFS ADS, symlinks, invalid numeric bounds, already-aborted `AbortSignal`, and Zip-Bomb overflows (enforcing cumulative `maxUncompressedBytes` across both STORE and DEFLATE entries plus `compressedSize === 0` ratio guard) without leaving partial staging directories.
- [ ] Mock `AddonLogger` receives structured `warn` events on offline fallback, corrupt JSON quarantine, and staging rollback, and a throwing `AddonLogger` never aborts recovery (verified against `InMemoryAddonFileSystem` state).
- [ ] All Ticket 02 contract tests import exclusively from `../src/index.ts` and execute: `pnpm run typecheck && pnpm --filter @yumeshelf/addons typecheck && pnpm --filter @yumeshelf/addons test`.

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons typecheck && pnpm --filter @yumeshelf/addons test
```
