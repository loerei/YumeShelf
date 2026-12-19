# PRD: Translator File Cache, Orchestrator Consolidation, and Browser-Safe Bergamot Manifest Subpath

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`
- **Upstream Prerequisite:** `docs/specs/29-legacy-js-dead-code-and-host-hygiene`

## Problem Statement
`@yumeshelf/translator` (`packages/yume-translator/`) owns translation pipelines, BYOK providers, and Bergamot offline NMT, yet four pieces of Electron-free translation logic and package test coverage remain scattered across `src/main/` and `src/renderer/`:
1. **Misplaced `FileTranslationCache` & `SaveEditorTranslationOrchestrator`:**
   - [src/main/save-editor/translation-cache.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-cache.ts) (540 lines, zero `electron` imports) implements `@yumeshelf/translator`'s `TranslationCache` interface on disk with V1 -> V2 schema migration, LRU eviction, and corrupt-file quarantine inside `src/main/save-editor/`.
   - [src/main/save-editor/translation-orchestrator.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.ts) (326 lines, zero `electron` and zero `node:*` imports) coordinates `TranslationPipeline`, `createTranslationProvider`, periodic cache flushes, and provider connection testing, while hardcoding `PERIODIC_FLUSH_CHUNKS = 10`, `PERIODIC_FLUSH_MS = 10_000`, and `DEFAULT_TEST_TIMEOUT_MS = 15_000` without option seams.
2. **Translation Config Normalization Buried Inside Directory Scanner:**
   - `normalizeSaveEditorTranslationConfig` and Bergamot idle-timeout bounds (`BERGAMOT_DEFAULT_IDLE_TIMEOUT_MS = 300_000`) are defined inside [src/main/library-state/scanner.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts), forcing directory-scanning code to import `@yumeshelf/translator/types` and own NMT/LLM provider configuration rules.
3. **1,934 Lines of Bergamot Package Tests Stranded Outside `packages/yume-translator/`:**
   - [src/main/save-editor/bergamot/bergamot-provider.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/bergamot-provider.test.ts) (863 lines) and [src/main/save-editor/bergamot/model-manager.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/model-manager.test.ts) (1,071 lines) test `@yumeshelf/translator/bergamot` exclusively, yet were left behind in `src/main/`, so `npm run test:translator` (`pnpm --filter @yumeshelf/translator test`) misses them completely.
4. **Blocked Browser Imports Forcing Duplicate NMT Route Planning & Language Catalogs in `.tsx` Modals:**
   - Because `@yumeshelf/translator/bergamot` barrels pure `model-manifest.ts` (`planBergamotRoute`) together with Node-only `BergamotModelManager` and `BergamotWorkerHost`, renderer modals cannot import `@yumeshelf/translator/bergamot`. Consequently, [src/renderer/components/modals/BergamotModelPanel.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/BergamotModelPanel.tsx) re-implements direct vs English-pivot (`from -> en -> to`) route resolution, `COMMON_CJK_PAIRS` preset expansion, and a `BATCH_DOWNLOAD_CONCURRENCY = 2` worker queue inline, while [src/renderer/components/modals/BergamotLanguageCombobox.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/BergamotLanguageCombobox.tsx) hardcodes a 25-language metadata table and NFD search normalizer inside a React view.

## Solution
Consolidate all Electron-free translation persistence, config normalization, orchestration, package tests, and browser-safe Bergamot manifest/routing primitives inside `@yumeshelf/translator` while preserving Node-free purity on browser-consumable entrypoints:
1. Extract `normalizeSaveEditorTranslationConfig` (plus canonical provider/timeout bounds) and `SaveEditorTranslationOrchestrator` (with injectable `periodicFlushChunks`, `periodicFlushMs`, and `defaultTestTimeoutMs` options and a narrow `TranslationSecretPort` decoupling it from Electron `safeStorage`) into `@yumeshelf/translator` root (`0` `node:*` imports).
2. Extract `FileTranslationCache` into a dedicated Node-only subpath `@yumeshelf/translator/file-cache` (`packages/yume-translator/src/file-cache/index.ts`) over an injectable `ITranslationCacheFileSystem` seam (`TranslationLogger` with `NOOP_LOGGER` default, zero raw `console.warn`, and monotonic `.corrupt.<now>.<seq>` quarantine), and relocate the stranded `bergamot-provider.test.ts` and `model-manager.test.ts` suites into `packages/yume-translator/tests/`.
3. Expose a pure Node-free subpath `@yumeshelf/translator/bergamot-manifest` exporting `planBergamotRoute`, `BERGAMOT_LANGUAGE_META`, NFD language search filtering, `COMMON_CJK_PAIRS` preset pair planning, and a pure `runBoundedConcurrencyQueue` helper with injectable `concurrency`, deleting duplicated routing/catalog logic from `BergamotModelPanel.tsx` and `BergamotLanguageCombobox.tsx`.

## User Stories
1. As a YumeShelf maintainer running `npm run test:translator`, I want all Bergamot provider, model-manager, file-cache, orchestrator, and config-normalizer tests executed directly inside `@yumeshelf/translator`.
2. As a frontend developer maintaining Bergamot offline NMT settings, I want `BergamotModelPanel` and `BergamotLanguageCombobox` to consume `planBergamotRoute` and language metadata directly from `@yumeshelf/translator/bergamot-manifest`, so NMT pivot rules have a single source of truth across main and renderer.
3. As a maintainer of `@yumeshelf/library`, I want `library-state/scanner.ts` decoupled from provider-specific NMT/LLM configuration validation rules.

## Implementation Decisions
- **Subpath Isolation (`ARCH-LIBRARY-SDK`):**
  - `@yumeshelf/translator` (root) and `@yumeshelf/translator/bergamot-manifest` MUST remain 100% free of `node:*` and `electron` imports (`"sideEffects": false`).
  - `@yumeshelf/translator/file-cache` isolates Node filesystem default adapters (`NodeTranslationCacheFs`) alongside `FileTranslationCache` and `ITranslationCacheFileSystem`.
  - `@yumeshelf/translator/bergamot` continues exporting Node-backed `BergamotModelManager`, `BergamotTranslationProvider`, and `BergamotWorkerHost` (re-exporting manifest helpers from `bergamot/model-manifest.ts` for backward compatibility).
- **Narrow Secret & Config Ports:** `SaveEditorTranslationOrchestrator` depends on `TranslationSecretStorePort` (`getKey`, `setKey`, `deleteKey`, `getStatus`) rather than concrete `src/main/save-editor/translation-secret-store.ts`, keeping `TranslationSecretStore` (Electron `safeStorage`) and `bergamot-worker.ts` (`process.parentPort`) as the only two host adapters remaining in `src/main/save-editor/`.
- **Bring-Your-Own-Logger:** `FileTranslationCache` routes quarantine/migration warnings through `TranslationLogger` (`NOOP_LOGGER` default); `src/main.ts` passes `translationLogger` (which already applies `sanitizeUserPaths` and `redactSecrets`).

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Internal module placement and package subpath exports (`@yumeshelf/translator/file-cache`, `@yumeshelf/translator/bergamot-manifest`); `FileTranslationCache` uses monotonic `.corrupt.<now>.<seq>` quarantine suffixes and `TranslationLogger` instead of ambient `console.warn`. Zero changes to `save_editor_translations_<lang>.json` V2 disk schema, IPC channels, or Bergamot modal UXUI.

## Testing Decisions
- **Package Contract & Subpath Purity Tests (`packages/yume-translator/tests/`):** Verify `FileTranslationCache` (V1 -> V2 migration, LRU eviction, concurrent per-language queueing, monotonic corrupt quarantine, future schema version protection) over an in-memory `ITranslationCacheFileSystem`, `SaveEditorTranslationOrchestrator` with millisecond flush/timeout thresholds, `bergamot-provider` + `model-manager` suites via `npm run test:translator`, ESM/CJS export smoke across all 5 subpaths (`.`, `./types`, `./bergamot`, `./bergamot-manifest`, `./file-cache`), and zero `node:` specifiers in compiled `dist/index.js` and `dist/bergamot-manifest.js`.
- **Renderer Modal Parity:** Keep `SettingsSaveEditorTab.test.tsx` and `SettingsModal.test.tsx` green after switching `BergamotModelPanel.tsx` and `BergamotLanguageCombobox.tsx` to `@yumeshelf/translator/bergamot-manifest`.

## Out of Scope
- UI application language packs (`src/main/language-packs/service.ts`), which are extracted into dedicated `@yumeshelf/i18n` in `PRD 32`.
- Splitting `SaveEditorIpcController` (covered by `PRD 35`).

## Tickets
- `01` — Extract `normalizeSaveEditorTranslationConfig` and `SaveEditorTranslationOrchestrator` to `@yumeshelf/translator` (`tickets/01-extract-config-normalizer-and-orchestrator.md`)
- `02` — Extract `FileTranslationCache` (`@yumeshelf/translator/file-cache`) and Relocate Stranded Bergamot Tests (`tickets/02-extract-file-cache-and-bergamot-tests.md`)
- `03` — Expose `@yumeshelf/translator/bergamot-manifest` Subpath and Deduplicate Renderer Bergamot Modals (`tickets/03-bergamot-manifest-subpath-and-modal-dedup.md`)
