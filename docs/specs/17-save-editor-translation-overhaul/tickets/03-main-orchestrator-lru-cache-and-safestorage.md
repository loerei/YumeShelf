# 03 — Main Process Orchestrator, Batched LRU Cache & `safeStorage` Secret Store

## Epic
PRD: Save Editor Translation Overhaul

## Status
planned

## Blocked by
- `01` — Scaffold `@yumeshelf/translator` Package, Core Pipeline & Google GTX Adapter
- `02` — BYOK Provider Adapters (Azure F0, DeepL, OpenAI-Compatible) & Connection Probe

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Build the thin Electron adapters in `src/main/save-editor/` (OS-encrypted `safeStorage` secret store, upgraded batched LRU file cache, and translation orchestrator) and extend `LibraryConfig` with strictly validated non-secret translation settings.

- [x] 1. **Non-Secret Translation Config Schema & Normalization**:
  - **Files:**
    - **[MODIFY]** [`src/main/library-state/scanner.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts)
    - **[MODIFY]** [`src/main/library-state/config.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/config.ts)
    - **[MODIFY]** [`src/main/library-state/config.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/config.test.ts)
  - Add `saveEditorTranslation?: SaveEditorTranslationConfig` to `LibraryConfig` (importing and re-exporting `SaveEditorTranslationConfig` directly from `@yumeshelf/translator/types` as the single source of truth — never re-declaring it inline) and allowlist `'saveEditorTranslation'` in `PERMISSIBLE_CONFIG_KEYS`.
  - Normalize cleanly in `normalizeLibraryConfigShape`: default to `{ provider: 'google-gtx' }` when absent or malformed; validate provider enum, string length bounds, and normalize `deepl.tier` to `'auto'` when `undefined`; strip any unexpected or credential-like keys (`apiKey`, `key`, `secret`, `token`, `password`, `__proto__`). In `updateLibraryConfig` (`src/main/library-state/config.ts`, line 818), replace `{ updates, error: err }` in `console.error` with `{ updates: sanitizeConfigUpdatesForLog(filteredUpdates), error: redactErrorMessageOrPreserveError(err), causeChain: extractSanitizedCauseChain(err) }`—logging only allowlisted `filteredUpdates` after recursively stripping `apiKey`/`key`/`secret`/`token`/`password` from `saveEditorTranslation` so unallowlisted top-level secret keys on `updates` (e.g., `updates.apiKey`) are never logged if `saveFn(db)` throws, while keeping `error` as a path/secret-sanitized `Error` instance (or updating `src/main/library-state/config.test.ts:375-381` symmetrically if the `error` shape changes).
  - Expand `src/main/library-state/config.test.ts` to assert:
    - `normalizeLibraryConfigShape({ saveEditorTranslation: { provider: 'deepl', deepl: {} } }).saveEditorTranslation?.deepl?.tier === 'auto'`.
    - `normalizeLibraryConfigShape({ saveEditorTranslation: { provider: 'azure', apiKey: 'SECRET_AZ', secret: 'S', token: 'T', azure: { region: 'eastus' } } })` strips `apiKey`, `secret`, and `token` while preserving `azure.region`.
    - `updateLibraryConfig(context, { saveEditorTranslation: { provider: 'azure', apiKey: 'SECRET_AZ', azure: { region: 'eastus' } } })` persists zero secret keys into `db.config.saveEditorTranslation`.
    - With `createTestContext({}, { saveShouldFail: true })` and a `console.error` spy (restored in `finally`/`afterEach`), calling `updateLibraryConfig` with `{ saveEditorTranslation: { provider: 'azure', apiKey: 'SECRET_AZ' } }` rejects, `JSON.stringify(errorSpy.mock.calls)` does NOT contain `'SECRET_AZ'`, and serialized log arguments contain the `[REDACTED]` marker (or sanitized error structure).

- [x] 2. **Electron `safeStorage` Secret Store Adapter (Zero Plaintext Guarantee)**:
  - **Files:**
    - **[NEW]** [`src/main/save-editor/translation-secret-store.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-secret-store.ts)
    - **[NEW]** [`src/main/save-editor/translation-secret-store.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-secret-store.test.ts)
  - Injectable `safeStorage` interface (`isEncryptionAvailable`, `encryptString`, `decryptString`), injectable `fsPromises` + `secretsFilePath` (`<userData>/save_editor_translation_secrets.enc`), and `nowProvider?: () => number` (defaulting to `Date.now`) for 100% in-memory MultiOS testing and deterministic `.corrupt.<ts>` quarantine filenames.
  - Behavior:
    - Serialize all `TranslationSecretStore` mutations and lazy initial load (`getKey`, `setKey`, `clearKey`, `getSecretStatus`) through an internal per-instance async promise queue chained with `prev.catch(() => {}).then(...)` (so transient write errors do not wedge subsequent operations) and commit `#keys` mutations only after atomic disk persistence succeeds when `safeStorage.isEncryptionAvailable()` is `true`.
    - Store decrypted keys in an ECMAScript `#private` field (`#keys`) so `Object.keys(store)` and `JSON.stringify(store)` cannot expose keys.
    - When `safeStorage.isEncryptionAvailable()` is `true`: encrypts JSON payload `{ schemaVersion: 1, keys: { azure?, deepl?, openai? } }` via `encryptString()`, ensures the parent directory exists (`await fsImpl.mkdir(path.dirname(secretsFilePath), { recursive: true })`) before opening `.tmp`, persists atomically via temp + `fsync` + `resilientRename` with restrictive POSIX permissions (`mode: 0o600` on temp and final `.enc` writes) wrapped in `try/catch` to close leaked file handles and unlink orphaned `.tmp` files on write/`fsync`/`rename` failure:
      ```ts
      let handle: fs.FileHandle | null = null;
      try {
        handle = await fsImpl.open(tmpPath, 'w', 0o600);
        await handle.writeFile(encryptedBuffer);
        await handle.sync();
        await handle.close();
        handle = null;
        await resilientRename(tmpPath, secretsFilePath, 5, 50, { promises: fsImpl } as unknown as typeof fs);
      } catch (err) {
        if (handle !== null) {
          await handle.close().catch(() => {});
        }
        await fsImpl.unlink(tmpPath).catch(() => {});
        throw err;
      }
      ```
      Treats decrypted payloads with `schemaVersion > 1` as read-only (`#isFutureVersion = true`, without quarantining; `setKey` and `clearKey` reject with `FUTURE_SCHEMA_VERSION` without mutating `#keys` or writing to disk), and quarantines undecryptable/corrupt `.enc` files to `.corrupt.<ts>` while emitting a `sanitizeUserPaths`- and `extractSanitizedCauseChain`-redacted `console.warn` (never logging raw decrypted key bytes or plaintext secrets):
      ```ts
      console.warn('[save-editor][secret-store] Quarantined corrupt or undecryptable secrets file:', {
        path: sanitizeUserPaths(quarantinePath),
        causeChain: extractSanitizedCauseChain(err),
      });
      ```
    - When `safeStorage.isEncryptionAvailable()` is `false` (e.g., minimal Linux without `libsecret`): **never** writes plaintext to disk; stores keys in `#keys` in process RAM only for the current session and exposes `persistenceMode: 'session-memory'` (vs `'os-keychain'`).
    - Exposes `getSecretStatus(): Promise<{ persistenceMode: 'os-keychain' | 'session-memory'; configured: Record<'azure' | 'deepl' | 'openai', boolean> }>` (never returns plaintext keys to IPC callers), `getKey(provider)`, `setKey(provider, key)`, and `clearKey(provider)`.
    - In `src/main/save-editor/translation-secret-store.test.ts`, include: (a) concurrent `setKey('azure', ...)` + `setKey('deepl', ...)` serialization and `JSON.stringify(store)` non-exposure assertions, (b) a `schemaVersion: 2` read-only test asserting the file is not quarantined and both `setKey` and `clearKey` reject with `FUTURE_SCHEMA_VERSION` without modifying disk, (c) a corrupt `.enc` quarantine test with a `console.warn` spy (restored in `finally`/`afterEach`) and a user-directory path (e.g., `C:\Users\alice\AppData\Roaming\YumeShelf\save_editor_translation_secrets.enc`) verifying the warning contains `<USER_DIR>`, omits the raw username (`alice`), and contains zero secret material, and (d) an atomic-write rollback test simulating `ENOSPC` / `EIO` during `handle.sync()` and `resilientRename()`, asserting that `handle.close()` is called, the `.tmp` sibling file is unlinked, and `#keys` remains unmutated.

- [x] 3. **Upgraded Batched LRU `FileTranslationCache` (v1 -> v2 Migration)**:
  - **Files:**
    - **[NEW]** [`src/main/save-editor/translation-cache.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-cache.ts)
    - **[MODIFY]** [`src/main/save-editor/index.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts)
    - **[MODIFY]** [`src/main/save-editor/translations.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translations.test.ts)
  - **Replaces:**
    - [`src/main/save-editor/index.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts) (`readTranslationsDisk`, `writeTranslationsDisk`, and `translationWriteQueues`)
  - Replace the per-batch full-file read/write loop in [`src/main/save-editor/index.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts) with `FileTranslationCache` implementing `@yumeshelf/translator`'s `TranslationCache` port as the sole disk reader/writer for `save_editor_translations_<lang>.json`:
    - Extend `FileTranslationCache` to accept `nowProvider?: () => number` (defaulting to `Date.now`, and forwarded from `SaveEditorServiceConfig.nowProvider` when `SaveEditorService` instantiates a default `FileTranslationCache`).
    - Implement per-language serialized lazy hydration (`ensureLoaded(cleanLang)` inside the per-language write queue before `getAll`, `getMany`, `setMany`, `deleteMany`, `flush`, or `clearCache` accesses `cleanLang`'s `Map`), including the `cleanLang === 'en'` legacy `save_editor_translations.json` -> `save_editor_translations_en.json` rename migration when the target file does not yet exist, and persisting legacy/`schemaVersion: 1` -> `schemaVersion: 2` upgrades immediately inside `ensureLoaded` (treating `EROFS`/write failures as non-fatal, matching existing `loadTranslations` behavior).
    - Expose `getAll(lang: string): Promise<Record<string, string>>` returning a clean `Record<string, string>` copy from the in-memory `Map` while filtering out `DANGEROUS_KEYS` (`__proto__`, `constructor`, `prototype`) on `getAll`, `setMany`, and load hydration (matching `sanitizeTranslationRecord` in `src/main/save-editor/index.ts`), and `deleteMany(lang: string, keys: readonly string[]): Promise<void>` removing keys from the language `Map` and marking dirty.
    - Record `futureVersionLangs: Set<string>` when `schemaVersion > 2` is encountered on disk: `setMany` / `deleteMany` safely no-op without mutating the in-memory `Map` or marking dirty, and `flush(lang): Promise<{ ok: boolean; error?: string }>` returns `{ ok: false, error: 'FUTURE_SCHEMA_VERSION' }` without writing to disk (and catches/sanitizes any other disk flush errors into `{ ok: false, error: sanitizeUserPaths(...) }`).
    - In `src/main/save-editor/index.ts`, extend `SaveEditorServiceConfig` with `translationCache?: FileTranslationCache` (creating a default `FileTranslationCache` only when omitted), route **both** `loadTranslations(lang)` (via `translationCache.getAll(lang)`) and `saveTranslations(lang, map)` (filtering `DANGEROUS_KEYS`, routing `k === v` removals through `translationCache.deleteMany(lang, ...)` and `k !== v` updates through `translationCache.setMany(lang, ...)`, then returning `await translationCache.flush(lang)`) through `translationCache`, and **remove** `readTranslationsDisk`, `writeTranslationsDisk`, and `translationWriteQueues` so no v1-only disk reader/writer or parallel write queue remains.
    - Update `src/main/save-editor/translations.test.ts` (removing `readTranslationsDisk` / `writeTranslationsDisk` imports) to test `FileTranslationCache` and `SaveEditorService.loadTranslations` / `saveTranslations` directly, carrying forward all existing brownfield assertions (`k === v` entry stripping/deletion, `DANGEROUS_KEYS` filtering, temp-handle `close()` and `.tmp.` unlink on `sync`/`rename` failure, `sanitizeUserPaths`-redacted `EACCES`/`EROFS` warnings, `os.tmpdir()` fallback when `app` is unavailable, and concurrent `saveTranslations` serialization) while updating disk payload expectations to `schemaVersion: 2` and testing `v1 -> v2` migration, legacy `save_editor_translations.json` migration, `schemaVersion > 2` (`FUTURE_SCHEMA_VERSION`) read-only protection, deterministic `.corrupt.<ts>` quarantine via `nowProvider`, a `__proto__` key-filtering test on `FileTranslationCache.getAll()` seeded via `JSON.parse('{"schemaVersion":2,"entries":{"__proto__":{"v":"evil","t":1},"HP":{"v":"HP","t":1}}}')` asserting both `Object.hasOwn(result, '__proto__') === false` and `result.HP === 'HP'`, and cold-start `getStats()` / `clearCache()` discovery on a fresh `FileTranslationCache` instance with pre-existing disk files (ignoring `.corrupt.*` / `.tmp.*` artifacts and `DANGEROUS_KEYS` filenames).
  - Schema v2: `{ schemaVersion: 2, entries: Record<string, { v: string; t: number }> }`:
    - Reads legacy flat JSON and `schemaVersion: 1` (`{ schemaVersion: 1, translations }`) transparently without data loss, migrating to v2 on `ensureLoaded` (with `EROFS` non-fatal).
    - Preserves `isFutureVersion` (`schemaVersion > 2`) read-only protection and corrupt-file quarantine.
    - Maintains an in-memory `Map<string, Map<string, { v: string; t: number }>>` keyed by `(cleanLang, sourceText)` with bounded LRU capacity (`maxEntriesPerLang = 50_000`, injectable for tests), dirty flag per language (`dirtyLangs.delete(cleanLang)` cleared only *after* atomic persistence succeeds so transient `EBUSY`/`ENOSPC` errors during periodic checkpoints do not prevent `before-quit` from retrying the flush), and `flush(lang?)` / `flushAll()` serialized through write queues using atomic temp + `fsync` + `resilientRename`. On initial `schemaVersion: 2` disk hydration, sort loaded entries ascending by `t` before inserting into the `Map`, and on both `getMany` hits and `setMany` updates perform `langMap.delete(key); langMap.set(key, { v, t: now() })` so `Map` iteration order tracks recency in $O(1)$ and eviction (`entriesMap.keys().next().value`) avoids scanning 50,000 entries.
    - Adds `getStats(lang?)` (entry counts + approximate disk bytes) and `clearCache(lang?)` (wipes in-memory map + unlinks file(s) safely):
      - When `getStats(lang?)` or `clearCache(lang?)` is called with `lang === undefined`, scan `translationsDir` via `fsImpl.readdir(translationsDir)` (gracefully ignoring `ENOENT`), matching strictly against `/^save_editor_translations_([a-zA-Z0-9_-]+)\.json$/` (plus exact `'save_editor_translations.json'`) and skipping any captured `<lang>` in `DANGEROUS_KEYS` (`__proto__`, `constructor`, `prototype`) so `.corrupt.*` / `.tmp.*` artifacts are never matched and prototype keys cannot pollute plain-object stats.
      - For `getStats()` (no `lang`), hydrate/stat each discovered language file (including `cleanLang` entries already in memory) via the per-language write queue (ignoring `ENOENT` on `stat`) so entry counts and approximate disk bytes are accurate immediately after app startup.
      - For `clearCache()` (no `lang`), compute the union of languages present in memory (`entriesByLang`, `loadedLangs`, `dirtyLangs`, `futureVersionLangs`) and discovered on disk via `readdir`, and perform each language's in-memory `Map`/`Set` removal and disk `unlink` (ignoring `ENOENT`) strictly *inside* that language's serialized write queue task (with legacy `save_editor_translations.json` unlinked inside `'en'`'s queue task) so in-flight `flush`/`setMany` tasks cannot interleave and re-write stale entries.

- [x] 4. **`SaveEditorTranslationOrchestrator` & Main Wiring**:
  - **Files:**
    - **[NEW]** [`src/main/save-editor/translation-orchestrator.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.ts)
    - **[NEW]** [`src/main/save-editor/translation-orchestrator.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.test.ts)
    - **[MODIFY]** [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts)
    - **[MODIFY]** [`src/main/window/app-lifecycle.ts`](file:///d:/Projects/YumeShelf/src/main/window/app-lifecycle.ts)
    - **[NEW]** [`src/main/window/app-lifecycle.test.ts`](file:///d:/Projects/YumeShelf/src/main/window/app-lifecycle.test.ts)
    - **[MODIFY]** [`src/main/ipc/types.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/types.ts)
  - Orchestrator exposes narrow DI options and methods consumed by `SaveEditorIpcController`:
    ```ts
    export interface SaveEditorTranslationOrchestratorLibraryPort {
      resolveLibraryConfig(): Promise<{ saveEditorTranslation?: SaveEditorTranslationConfig } | null | undefined>;
      updateLibraryConfig(updates: { saveEditorTranslation?: SaveEditorTranslationConfig }): Promise<unknown>;
    }

    export interface SaveEditorTranslationOrchestratorOptions {
      readonly libraryState: SaveEditorTranslationOrchestratorLibraryPort;
      readonly secretStore: TranslationSecretStore;
      readonly translationCache: FileTranslationCache;
      readonly logger?: TranslationLogger;
      readonly fetchFn?: typeof fetch;
      readonly now?: () => number;
      readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
      readonly random?: () => number;
    }
    ```
    - Forward `logger`, `fetchFn`, `now`, `sleep`, and `random` into `createTranslationProvider` and `TranslationPipeline`:
      ```ts
      // Inside SaveEditorTranslationOrchestrator.translateBatch:
      const pipeline = new TranslationPipeline({
        provider,
        cache: this.translationCache,
        logger: this.logger,
        now: this.now,
        sleep: this.sleep,
      });
      ```
    - `translateBatch(texts, targetLang, { signal, timeoutMs, onProgress })`: reads active `saveEditorTranslation` config from `libraryState.resolveLibraryConfig()` + secret from `TranslationSecretStore`, constructs the provider via `createTranslationProvider`, executes `TranslationPipeline`, flushes dirty cache on periodic checkpoints (every `10` completed chunks or `10_000ms` of elapsed monotonic time) and in `finally` (so partial progress survives cancel/error without per-chunk write amplification).
    - `getConfigStatus()`: merges non-secret config + `TranslationSecretStore.getSecretStatus()`.
    - `updateConfig(patch)`: persists non-secret fields via `libraryState.updateLibraryConfig`, applies optional `apiKey` / `clearApiKey` through `TranslationSecretStore`, returns updated `getConfigStatus()`.
    - `testProvider(draftPatch?)`: runs provider `testConnection()` using draft or saved config + draft or stored secret, redacting secrets from any error.
    - `getCacheStats(lang?)`, `clearCache(lang?)`, and `flushCache()` (idempotent via `FileTranslationCache.flushAll()`, hooked into `app.on('before-quit')` in [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts)).
  - Composition root & IPC seam wiring:
    - In [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts), instantiate a **single** `FileTranslationCache` for `<userData>` and pass that exact instance into both `createSaveEditorService({ ..., translationCache })` and `createSaveEditorTranslationOrchestrator({ ..., translationCache, logger: translationLogger })`, where `translationLogger` wraps `sanitizeUserPaths` and `redactSecrets` (guarding `JSON.stringify(context)` in `try/catch` and omitting the second argument when `context === undefined`):
      ```ts
      import { sanitizeUserPaths } from './shared/path-sanitizer';
      import { redactSecrets } from '@yumeshelf/translator';

      const formatLogPayload = (value: unknown): string => {
        try {
          return redactSecrets(sanitizeUserPaths(JSON.stringify(value)), []);
        } catch {
          return redactSecrets(sanitizeUserPaths(String(value)), []);
        }
      };

      const translationLogger: TranslationLogger = {
        warn: (message, context) => {
          const safeMsg = `[save-editor][translator] ${redactSecrets(sanitizeUserPaths(message), [])}`;
          if (context !== undefined) {
            console.warn(safeMsg, formatLogPayload(context));
          } else {
            console.warn(safeMsg);
          }
        },
        error: (message, context) => {
          const safeMsg = `[save-editor][translator] ${redactSecrets(sanitizeUserPaths(message), [])}`;
          if (context !== undefined) {
            console.error(safeMsg, formatLogPayload(context));
          } else {
            console.error(safeMsg);
          }
        },
      };
      ```
    - In [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts), update `app.on('before-quit', (event) => { ... })` to use a 3-state lifecycle guard (`let quitFlushState: 'idle' | 'flushing' | 'done' = 'idle';`): when `'done'`, return immediately; when `'flushing'`, call `event.preventDefault(); return;`; when `'idle'`, set `'flushing'`, call `event.preventDefault()`, await `Promise.race([Promise.allSettled([iconPipeline.flushCache(), saveEditorTranslationOrchestrator.flushCache()]), new Promise<void>((resolve) => { timeoutHandle = setTimeout(resolve, 3000); timeoutHandle.unref(); })])`, clear `timeoutHandle` in `finally`, set `'done'`, and call `app.quit()`.
    - Standardize the injected property name on `RegisterIpcOptions` ([`src/main/ipc/types.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/types.ts)) and `MainRuntimeConfig` ([`src/main/window/app-lifecycle.ts`](file:///d:/Projects/YumeShelf/src/main/window/app-lifecycle.ts)) as `saveEditorTranslationOrchestrator?: SaveEditorTranslationOrchestrator`, and explicitly destructure `saveEditorTranslationOrchestrator` inside `startMainRuntime(...)` in `src/main/window/app-lifecycle.ts` and forward it into `registerMainIpc({ ..., saveEditorTranslationOrchestrator })`.
    - Add a unit test in `src/main/window/app-lifecycle.test.ts` (with mocked `registerMainIpc`, `createMainWindow`, `iconPipeline`, and `logStartupDiagnostics`) asserting `startMainRuntime({ ..., saveEditorTranslationOrchestrator })` forwards `saveEditorTranslationOrchestrator` to `registerMainIpc`.
    - In [`src/main/save-editor/translation-orchestrator.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.test.ts), exercise the real `SaveEditorTranslationOrchestrator` + `createTranslationProvider` + `TranslationPipeline` + `FileTranslationCache` + `TranslationSecretStore` using injected `fetchFn`, `now`, `sleep`, and `logger` (banning `vi.mock('@yumeshelf/translator')` and `globalThis.fetch` monkeypatching), verifying partial cache flush on cancel/error, `testProvider(draftPatch)` secret redaction, injected `logger` forwarding to `TranslationPipeline` on recoverable/terminal failures, and that `orchestrator.translateBatch()` results are immediately visible to `saveEditorService.loadTranslations()` and `orchestrator.clearCache()` clears what `saveEditorService.loadTranslations()` returns.

## Acceptance Criteria
- [x] `normalizeLibraryConfigShape` and `updateLibraryConfig` strip any secret fields (`apiKey`, `secret`, `token`) from `saveEditorTranslation` so API keys can never be persisted in `library-db.json` or logged via `console.error` on `saveFn` failure, and `normalizeLibraryConfigShape` normalizes `deepl.tier` to `'auto'` when `undefined`.
- [x] `TranslationSecretStore` serializes all reads/writes via an internal queue, stores decrypted keys in `#keys`, writes only `safeStorage`-encrypted bytes with `mode: 0o600` when encryption is available (closing temp handles and unlinking `.tmp` siblings on `write`/`sync`/`rename` failure without mutating `#keys`), treats `schemaVersion > 1` as read-only (rejecting `setKey`/`clearKey` with `FUTURE_SCHEMA_VERSION` without mutating `#keys` or disk), emits `sanitizeUserPaths`-redacted warnings on corrupt `.enc` quarantine, writes zero files when encryption is unavailable (`persistenceMode: 'session-memory'`), and never returns plaintext keys from `getSecretStatus()`.
- [x] `FileTranslationCache` loads existing `schemaVersion: 1` files without data loss, filters `DANGEROUS_KEYS` in `getAll`/`setMany`/load hydration, enforces `maxEntriesPerLang` LRU eviction in $O(1)$ (`delete` + `set` on `getMany`/`setMany` and ascending `t` sort on load), batches multiple `setMany` calls into a single atomic disk write on `flush()`, and supports cold-start `getStats()` and queue-serialized `clearCache()` via strict `readdir` discovery.
- [x] `SaveEditorService` and `SaveEditorTranslationOrchestrator` share the single `FileTranslationCache` instance created in `src/main.ts` so `translateBatch()` and `clearCache()` stay immediately consistent with `saveEditorService.loadTranslations()` and `saveTranslations()`, and `SaveEditorService.loadTranslations(lang)` delegates to `FileTranslationCache` and reads `schemaVersion: 2` files without triggering `isFutureVersion`.
- [x] `SaveEditorTranslationOrchestrator` forwards `logger` to `TranslationPipeline` (wired with a `sanitizeUserPaths`- and `redactSecrets`-wrapped `TranslationLogger` in `src/main.ts`), flushes translated cache entries on periodic checkpoints and in `finally` (even when cancelled or errored), and `src/main.ts` awaits `flushCache()` on `before-quit` using a 3-state guard (`'idle' | 'flushing' | 'done'`) bounded to `3000ms`.
- [x] Execute automated verification command: `npm run build:main && npx vitest run src/main/library-state/config.test.ts src/main/save-editor/translations.test.ts src/main/save-editor/translation-secret-store.test.ts src/main/save-editor/translation-orchestrator.test.ts src/main/window/app-lifecycle.test.ts && npm run typecheck`.

## Verification Command
```bash
npm run build:main && npx vitest run src/main/library-state/config.test.ts src/main/save-editor/translations.test.ts src/main/save-editor/translation-secret-store.test.ts src/main/save-editor/translation-orchestrator.test.ts src/main/window/app-lifecycle.test.ts && npm run typecheck
```
