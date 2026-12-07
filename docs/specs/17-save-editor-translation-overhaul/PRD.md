# PRD: Save Editor Translation Overhaul

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `22ddd23c99b39802e1b81d8141144b26773f4034`

## Problem Statement

Bulk-translating save field labels in the Save Editor frequently fails with `HTTP 429: Too Many Requests` (often immediately at `chunkIndex: 0`) and suffers from architectural entanglement across three layers:

1. **Aggressive Unofficial Scraping & Rate-Limit Spiral:** `save-editor:translate-batch` in [`src/main/ipc/controllers/save-editor.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.ts) is hardcoded to Google's unofficial `translate.googleapis.com/translate_a/single?client=gtx` GET endpoint. When newline-joined chunks drift in line count, `runBoundedFallback` explodes a single chunk into N concurrent item-by-item requests (`CONCURRENCY_LIMIT = 4`), tripping IP rate limits. Meanwhile, `fetchWithRetry` immediately circuit-breaks on HTTP `429` without retrying or respecting `Retry-After`.
2. **Tightly Coupled Multi-Layer Leakage:** 420 lines of chunking, retry, fallback, and GTX response parsing live inline inside the IPC controller, while duplicate GTX URL byte limits (`MAX_ENCODED_BYTES = 1500`, `MAX_BATCH_CHARS = 2000`), inter-batch throttling (`600ms`), and per-batch disk cache writes are embedded inside the React UI component [`src/renderer/save-editor/components/SaveEditorSearchBar.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorSearchBar.tsx).
3. **Cache Write Amplification & Unbounded Disk Growth:** Per-language persistence (`save_editor_translations_<lang>.json` in [`src/main/save-editor/index.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts)) re-reads, merges, serializes, and fsyncs the entire file after every 15-item batch with no bounded capacity (LRU cap) and no cache lookup inside the Main translation pipeline.
4. **No Pluggable Provider Seam or BYOK Support:** Users cannot configure reliable JSON-array providers (Azure Translator F0, DeepL Free/Pro, or OpenAI-compatible endpoints including local Ollama/LM Studio) and there is no OS-encrypted credential storage (`safeStorage`) or dedicated `Save Editor` Settings tab.

## Solution

Extract a pure, Electron-free translation core into a new workspace package `packages/yume-translator` (`@yumeshelf/translator`), keeping the Electron Main process (`src/main/`) strictly as a lightweight orchestrator supplying platform adapters (`safeStorage` secret store, batched LRU file cache, IPC progress streaming):

1. **Headless Core (`@yumeshelf/translator`):**
   - Deep `TranslationPipeline` encapsulating deduplication, cache lookup/write through `TranslationCache`, provider-declared chunking, bounded exponential backoff with full jitter and `Retry-After` (seconds + HTTP-date) handling including capped `429` retry, recursive bisection fallback on newline/key-count drift, `AbortSignal` propagation, and per-chunk progress emission.
   - Pluggable `TranslationProvider` adapter interface with 4 built-in adapters: `GoogleGtxProvider` (zero-config default), `AzureTranslatorProvider`, `DeepLProvider`, and `OpenAiCompatibleProvider` (supporting remote `https://` endpoints and loopback `http://` for local LLMs).
2. **Main Process Adapters (`src/main/save-editor/`):**
   - `TranslationSecretStore` encrypting BYOK API keys at rest via Electron `safeStorage` (never writing plaintext to disk or sending plaintext keys to Renderer; falling back to session-only in-memory storage with an explicit UI warning on headless Linux when OS keyring encryption is unavailable).
   - Upgraded `FileTranslationCache` (`save_editor_translations_<lang>.json` schema v2 with automatic backward-compatible v1 load, shared key `(targetLang, sourceText)`, in-memory Map index, LRU eviction cap, batched flush per job/interval, stats, and `clearCache`).
   - `SaveEditorTranslationOrchestrator` combining persisted non-secret config, encrypted secrets, disk cache, and `@yumeshelf/translator`.
3. **Single-Call IPC Streaming & Settings UI:**
   - Renderer sends all untranslated unique labels in one `save-editor:translate-batch` call; Main streams incremental `save-editor:translate-progress` events (`{ jobId, completed, total, partialTranslations, status }`) so UI updates progressively and resets its inactivity watchdog cleanly.
   - Add a `Save Editor` section/tab in [`SettingsModal.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsModal.tsx) consolidating `autoAllowLargeSaves` (moved from `System`), provider selection, BYOK forms, `Test Connection`, and cache statistics + `Clear Cache`.

## User Stories

1. As a Save Editor user, I want bulk translation to handle transient `429` responses and line-count mismatches safely without firing request bursts, so that translating hundreds of save fields completes reliably with zero-config defaults.
2. As a power user, I want to configure my own Azure Translator, DeepL, or OpenAI-compatible (including local Ollama/LM Studio) credentials in Settings and test the connection, so that I get higher quality and higher throughput without rate limits.
3. As a privacy-conscious user, I want my BYOK API keys encrypted via my OS keychain (`safeStorage`) and never saved in plaintext config files or logs, so that my credentials stay safe on disk.
4. As a user editing multiple save slots for the same game, I want previously translated labels to load instantly from local cache with zero network calls and a manual Clear Cache option when I switch providers, so that I save quota and time.

## Implementation Decisions

- **Workspace Package Boundary (`packages/yume-translator`):** Pure TypeScript package (`@yumeshelf/translator`) matching `packages/yume-engine` conventions (`type: "module"`, dual ESM/CJS via `tsup`, strict TypeScript, `node --test`, zero Electron imports, zero runtime npm dependencies). Keeps `@yumeshelf/engine` focused strictly on local binary/save/codec inspection with zero HTTP code.
- **Provider Seam (`TranslationProvider`):** Each provider declares its own `limits: { maxItemsPerBatch, maxCharsPerBatch, maxEncodedBytesPerBatch?, maxConcurrency, defaultInterChunkDelayMs }` and implements `translateChunk(texts, options)` and `testConnection(options)`.
- **Retry & Bisect Strategy:**
  - `fetchWithRetry` handles `5xx`, transient network errors, and `429` (capped retries per provider, e.g., `maxRetries429 = 2` for GTX, `3` for BYOK) honoring `Retry-After` (both integer seconds and RFC 7231 HTTP-date) with full jitter clamped to remaining deadline and per-attempt cap.
  - On line-count mismatch (GTX) or missing/drifted JSON keys (OpenAI-compatible), recursively bisect the chunk (`[0..mid]` and `[mid..n]`) down to single-item fallback sequentially (concurrency 1 on GTX) instead of exploding into parallel bursts.
- **OpenAI-Compatible Contract & Safety:**
  - Endpoint URL validation allows `https:` for remote hosts and `http:` strictly for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). API key is optional for loopback local servers.
  - Translates using an indexed JSON object contract (`{ "0": "...", "1": "..." }`) with strict system framing marking save labels as untrusted data to mitigate prompt injection, validating exact key set parity before accepting results.
- **Cache Storage & Key Strategy:**
  - Upgrade `save_editor_translations_<lang>.json` from `schemaVersion: 1` (`Record<string, string>`) to `schemaVersion: 2` (`{ schemaVersion: 2, entries: Record<string, { v: string; t: number }> }`) with transparent read/upgrade of existing v1 files and quarantine of corrupt files.
  - Shared cache key `(targetLang, sourceText)` across providers so mid-game provider switching reuses prior hits; Settings provides explicit `Clear Cache` for full re-translation.
  - Bounded capacity (`MAX_CACHE_ENTRIES_PER_LANG = 50_000`) with LRU eviction based on `t` (last-access epoch ms), in-memory Map index, and batched atomic disk flush at chunk checkpoints / job completion / app `before-quit` (eliminating per-15-item full-file fsync).
- **Secret Storage & Config Schema:**
  - Non-secret translation settings stored under `config.saveEditorTranslation` in `library-db.json` (normalized in [`src/main/library-state/scanner.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts) and allowlisted in [`src/main/library-state/config.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/config.ts)): `{ provider: 'google-gtx' | 'azure' | 'deepl' | 'openai', azure?: { region, endpoint? }, deepl?: { tier?: 'auto' | 'free' | 'pro', endpoint? }, openai?: { baseUrl, model } }`.
  - Secrets stored in `<userData>/save_editor_translation_secrets.enc` encrypted via Electron `safeStorage.encryptString()`. If `safeStorage.isEncryptionAvailable()` returns `false`, secrets are never written to disk; `TranslationSecretStore` holds them in process RAM for the current session only and reports `persistenceMode: 'session-memory'` to Settings UI.
- **IPC Progress Streaming:**
  - `save-editor:translate-batch` accepts the full untranslated label list (up to `10_000` unique strings, individual string <= `500` chars) and emits `save-editor:translate-progress` events to `event.sender` with `{ jobId, completed, total, partialTranslations, status: 'translating' | 'rate-limited' | 'complete' }`.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: `save-editor:translate-batch` no longer rejects requests above `100` items or `2000` total chars (the old GTX-specific limit); it accepts full save-label batches (up to `10_000` strings) and delegates chunking to the active provider adapter while streaming progress via `save-editor:translate-progress`.
- **`INTENTIONALLY_CHANGED`**: HTTP `429` responses in the translation pipeline now perform bounded retry with `Retry-After` + jitter (up to provider retry cap) instead of immediately failing on the first `429`, and line-count mismatches bisect chunks sequentially instead of fanning out 4 concurrent item requests.
- **`INTENTIONALLY_CHANGED`**: `SaveEditorSearchBar.tsx` delegates chunking, inter-batch pacing, and cache persistence to the Main translation pipeline via one `translateBatch` invocation + `onTranslateProgress` subscription instead of looping 15-item batches and calling `saveTranslations` per batch in Renderer.
- **`INTENTIONALLY_CHANGED`**: `SettingsModal.tsx` adds a `Save Editor` navigation tab/section (`id="settings-panel-save-editor"`) and relocates the existing `Always Allow Large Saves (>64 MB)` (`autoAllowLargeSaves`) setting from `SettingsSystemTab.tsx` into `SettingsSaveEditorTab.tsx` while preserving its exact config key and persistence behavior.
- **`INTENTIONALLY_CHANGED`**: On-disk translation cache files (`save_editor_translations_<lang>.json`) upgrade from `schemaVersion: 1` to `schemaVersion: 2` (with LRU timestamps and 50,000-entry cap) on next write while reading existing v1 files seamlessly without data loss.

## Testing Decisions

- **Headless Package Tests (`@yumeshelf/translator`):** Run via `pnpm --filter @yumeshelf/translator test` (`npm run build && node --experimental-strip-types --test tests/**/*.test.ts`, importing from `../dist/index.js`). Inject deterministic `fetch`, fake monotonic clock/sleep, and in-memory `TranslationCache` to verify retry/backoff, `Retry-After` (seconds & HTTP-date), `429` retry cap, recursive bisect, OpenAI indexed JSON validation + prompt-injection resilience, URL allowlist, and `AbortSignal` cancellation with zero network I/O.
- **Main Adapter Tests (Vitest):** Test `TranslationSecretStore` with mocked `safeStorage` (both encrypted-disk and keyring-unavailable session-memory modes, verifying zero plaintext writes and zero secret leakage in status/errors), and `FileTranslationCache` with virtual `fsPromises` (v1 -> v2 upgrade, LRU eviction, batched flush, corrupt quarantine, `clearCache`).
- **IPC & UI Tests (Vitest):** Update [`save-editor.controller.test.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.test.ts), [`SaveEditorSearchBar.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorSearchBar.test.tsx), and [`SettingsModal.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsModal.test.tsx) to verify progress streaming, cancellation, watchdog reset, slot-switch cache reuse, BYOK Settings forms, `Test Connection`, `Clear Cache`, and relocated `autoAllowLargeSaves`.

## Out of Scope

- Offline local NMT via Bergamot WASM / `utilityProcess` and model downloader (tracked separately in `docs/specs/18-bergamot-offline-nmt/`).
- Refactoring `src/main/translation/translation-service.ts` (XUnity.AutoTranslator in-game HTTP proxy) to consume `@yumeshelf/translator`.
- Adding native SQLite (`better-sqlite3`) or upgrading Electron runtime version.
- Custom glossary / per-game terminology override dictionaries.

## Tickets

**Critical Path:** `01 -> 02 -> 03 -> 04 -> 05`

- `01` — Scaffold `@yumeshelf/translator` Package, Core Pipeline & Google GTX Adapter (`tickets/01-scaffold-yume-translator-pipeline-and-gtx.md`)
- `02` — BYOK Provider Adapters (Azure F0, DeepL, OpenAI-Compatible) & Connection Probe (`tickets/02-byok-provider-adapters-and-connection-probe.md`)
- `03` — Main Process Orchestrator, Batched LRU Cache & `safeStorage` Secret Store (`tickets/03-main-orchestrator-lru-cache-and-safestorage.md`)
- `04` — IPC Progress Streaming, Thin Controller Cutover & Save Editor UI Simplification (`tickets/04-ipc-progress-streaming-and-save-editor-ui-cutover.md`)
- `05` — Settings `Save Editor` Tab UI (Provider, BYOK, Test Connection & Cache) (`tickets/05-settings-save-editor-tab-ui.md`)
