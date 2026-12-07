# PRD: Bergamot Offline NMT Provider

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `78a72db25436be49eef0593579b2c9a34b7eca7c`
- **Upstream Prerequisite:** `17-save-editor-translation-overhaul` *(landed in `3172440` / `v2.7.0`)*

## Problem Statement

Users who want completely offline, CPU-only, zero-API-key, and rate-limit-free Save Editor label translation (without installing an external local LLM runtime like Ollama or LM Studio) currently have no built-in offline machine translation option. Running neural machine translation directly inside Electron's Main process risks freezing the UI event loop, retaining large WASM linear memory allocations indefinitely, or crashing the entire application on WASM OOM.

## Solution

Add an optional local offline NMT provider (`'bergamot'`) powered by Bergamot (`@browsermt/bergamot-translator` / Firefox Translations Marian int8 quantized WASM models, ~20-35 MB per language pair) as a pluggable adapter behind the `@yumeshelf/translator` `TranslationProvider` and `SaveEditorTranslationOrchestrator` seams landed in Epic 17:

1. **Verified Model Storage Manager (`src/main/save-editor/bergamot/`):** Pinned HTTPS model manifest (verified against `mozilla/firefox-translations-models` release artifacts and licensing metadata), one-click streaming download with SHA-256 verification, atomic `.tmp` -> final install, `AbortSignal` cancellation, disk-size reporting, and one-click deletion under Electron `userData/translation-models/bergamot/`.
2. **Isolated `utilityProcess` WASM Runtime & Pivot Routing:** Execute Bergamot Marian WASM inference strictly inside an Electron `utilityProcess` (`bergamot-worker.ts`, never on the Main process thread or Renderer) for crash/OOM containment, responsive cancellation, direct single-hop or two-hop English pivot (`src -> en -> target`) chaining, and guaranteed OS memory reclamation via explicit or idle-timeout `SIGTERM -> SIGKILL` process teardown.
3. **Settings `Save Editor` Offline NMT UI & IPC Integration:** Add `BergamotIpcController` (registered in `IpcRouter`) alongside `SaveEditorIpcController`, and extend `src/preload.ts`, `src/shared/types/ipc.d.ts`, `src/shared/translation-error-wire.ts`, `BergamotModelPanel.tsx`, `useBergamotModels.ts`, `SettingsSaveEditorTab.tsx`, `SettingsModal.tsx`, `SaveEditorSearchBar.tsx`, and all 4 repository locales (`src/locales/builtins/{en,ja,zh}.json` and `language-packs/packs/vi.json`) with the `'bergamot'` provider option, per-pair download/cancel/delete controls, runtime Loaded/Unloaded status + manual Unload button, and transparent pivot-quality notices.

## User Stories

1. As an offline Save Editor user, I want to download a compact (~20-35 MB) language-pair model with one click in Settings and delete it when no longer needed, so that I can translate save labels without internet access or external API keys.
2. As a user translating non-English target languages (e.g., `ja -> vi` or `zh -> vi`), I want the runtime to automatically chain through an English pivot (`ja-en` + `en-vi`) when both models are installed, while clearly communicating pivot requirements and quality tradeoffs.
3. As a desktop user concerned about RAM and responsiveness, I want offline translation to never freeze the UI, cancel immediately when aborted, and unload its WASM worker automatically after idle inactivity to release memory back to the OS.

## Implementation Decisions

- **Type & Contract Extensions (`@yumeshelf/translator`):**
  - Extend `TranslationProviderId` in `packages/yume-translator/src/types.ts` with `'bergamot'`.
  - Extend `SaveEditorTranslationConfig` with optional `readonly bergamot?: { readonly idleTimeoutMs?: number }` (default `300_000` ms / 5 minutes; normalized and clamped in `src/main/library-state/scanner.ts`).
  - Extend `TranslationErrorCode` with `'MODEL_MISSING'` and `'WORKER_CRASHED'` and extend `TranslationError` / `TranslationErrorOptions` in `packages/yume-translator/src/errors.ts` with optional `readonly missingPairs?: readonly string[]` (and register both error codes in `VALID_TRANSLATION_ERROR_CODES` in `save-editor.controller.ts` plus a shared `src/shared/translation-error-wire.ts` codec to preserve `code` and `missingPairs` across Electron `ipcMain.handle` Error-property stripping) so missing local models and unrecoverable worker crashes propagate through `TranslationPipeline`, `SaveEditorTranslationOrchestrator`, and `SaveEditorSearchBar` with typed, actionable error handling (zero silent fallback to online providers).
  - Keep `@yumeshelf/translator` strictly headless and Node/Electron-agnostic: `createTranslationProvider()` throws a typed configuration error if invoked directly for `'bergamot'` without an injected Electron-side provider; `SaveEditorTranslationOrchestrator` accepts an optional injected `bergamotProvider` (`TranslationProvider`) and routes `config.provider === 'bergamot'` to it while preserving the shared `FileTranslationCache` v2 (`schemaVersion: 2`) and `save-editor:translate-progress` streaming.
- **Process Isolation (`utilityProcess` over `worker_threads`):** Bergamot WASM runs inside a dedicated Electron `utilityProcess` (`src/main/save-editor/bergamot/bergamot-worker.ts`) managed by `BergamotWorkerHost` (`src/main/save-editor/bergamot/bergamot-worker-host.ts`) so WASM panics or OOM aborts never terminate the Main process, and unloading/cancelling terminates the child process (`SIGTERM` -> bounded grace window -> `SIGKILL`) to guarantee 100% linear WASM memory reclamation.
- **Model Integrity, Pinned Catalog & Filesystem Safety:**
  - `src/main/save-editor/bergamot/model-manifest.ts` pins exact verified `https://` artifact URLs, byte sizes, SHA-256 digests, and license attribution sourced from `mozilla/firefox-translations-models` (only pairs with verified upstream artifacts appear in the catalog; initial target set covers `ja-en`, `zh-en`, `en-vi`, and verified European/CJK pairs).
  - `src/main/save-editor/bergamot/model-manager.ts` enforces allowlisted `https://` hosts, strict per-file byte ceilings, `AbortSignal` cancellation, SHA-256 verification before atomic `.tmp` -> final rename, pair-ID regex validation against path traversal, per-pair download locks, an explicit async `sweepStaleTempFiles()` bootstrap seam invoked in `app.whenReady()`, and atomic deletion.
  - All filesystem and path operations adhere to MultiOS standards (injectable `IFileSystem` / `targetPlatform`, `path.join` / `path.normalize`, zero hardcoded Windows separators).
- **Direct vs. English-Pivot Routing:** Single-hop execution when a direct `<src>-<target>` model is installed; two-hop English pivot (`<src>-en` then `en-<target>`) when no direct pair exists and both pivot halves are installed. Fail upfront with `TranslationError('MODEL_MISSING', ...)` listing the exact missing `pairId`(s) rather than silently falling back to an online provider.
- **Packaging (`package.json`):** Include the compiled worker entry and `@browsermt/bergamot-translator` WASM assets in `build.files` and `build.asarUnpack` so `utilityProcess.fork()` can resolve the worker script and load `.wasm` binaries inside packaged Electron builds on Windows, Linux, and macOS.
- **Memory & Idle Lifecycle:** Lazy-spawn the `utilityProcess` on first translation request; terminate and free memory on explicit user unload, job cancellation when worker is unresponsive, app shutdown (`before-quit` in `src/main.ts`), or idle timeout (default 5 minutes).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.

- **`INTENTIONALLY_CHANGED`**: Extend `TranslationProviderId`, `TranslationErrorCode`, `TranslationError`, `SaveEditorTranslationConfig`, `IpcRouter` (`BergamotIpcController`), `SaveEditorIpcController`, `preload.ts`, `SettingsSaveEditorTab.tsx`, `SettingsModal.tsx`, `SaveEditorSearchBar.tsx`, and the 4 repository locale files (`src/locales/builtins/{en,ja,zh}.json` and `language-packs/packs/vi.json`) to add `'bergamot'` (Offline NMT), per-pair model download/cancel/delete controls, runtime status + manual Unload control, and actionable missing-model error guidance.

## Testing Decisions

- **Model Manager Tests (`src/main/save-editor/bergamot/model-manager.test.ts`):** Verify manifest validation, direct vs. pivot route planning, HTTPS host allowlisting, SHA-256 mismatch rejection with `.tmp` cleanup, byte-ceiling enforcement, path-traversal defense, per-pair concurrency locking, `AbortSignal` mid-download cancellation, and atomic delete using injectable fetch/filesystem doubles (100% in-memory, MultiOS-safe).
- **Worker Host & Provider Tests (`src/main/save-editor/bergamot/bergamot-provider.test.ts`):** Verify direct and two-hop English pivot chaining with 1-to-1 ordering, `MODEL_MISSING` error reporting, `AbortSignal` cancellation, unexpected worker crash recovery (`WORKER_CRASHED` + clean respawn), two-stage `SIGTERM -> SIGKILL` termination, idle auto-unload timer firing/reset, `FileTranslationCache` reuse, and `before-quit` teardown using an injectable `utilityProcess` double.
- **IPC & Settings UI Tests (`src/shared/translation-error-wire.test.ts`, `src/main/ipc/controllers/bergamot.controller.test.ts`, `src/main/ipc/controllers/save-editor.controller.test.ts`, `src/renderer/components/modals/SettingsSaveEditorTab.test.tsx`, `src/renderer/save-editor/components/SaveEditorSearchBar.test.tsx`):** Verify wire-error codec round-trips (including Electron IPC prefix stripping), Bergamot IPC validation/progress streaming, worker unload before delete, selecting `'bergamot'` in Settings, download progress/cancel/delete flows, pivot quality notice, manual unload state updates, `useBergamotModels` unmount cleanup, `MODEL_MISSING` guidance in Save Editor, and 4-locale key parity.

## Out of Scope

- Bundling Bergamot language models inside the YumeShelf installer binary (all models remain opt-in runtime downloads).
- Training, fine-tuning, or quantizing custom Marian/Bergamot models.
- Replacing or migrating `src/main/translation/translation-service.ts` (XUnity in-game proxy).

## Tickets

**Critical Path:** 01 -> 02 -> 03.1 -> 03.2

- `01` — Bergamot Model Manifest, Verified Downloader & Local Storage Manager (`tickets/01-bergamot-model-manifest-and-downloader.md`)
- `02` — Bergamot `utilityProcess` WASM Worker, Pivot Routing & Idle Unload Lifecycle (`tickets/02-bergamot-utility-process-worker-and-pivot.md`)
- `03.1` — Bergamot IPC Controller, Wire Error Codec & Preload Bridge (`tickets/03.1-bergamot-ipc-and-wire-codec.md`)
- `03.2` — Settings `Save Editor` Offline NMT UI & End-to-End Integration (`tickets/03.2-settings-save-editor-bergamot-ui.md`)
