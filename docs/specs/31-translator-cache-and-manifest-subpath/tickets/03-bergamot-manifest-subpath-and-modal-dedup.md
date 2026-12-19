# 03 — Expose `@yumeshelf/translator/bergamot-manifest` Subpath and Deduplicate Renderer Bergamot Modals

## Epic
PRD: Translator File Cache, Orchestrator Consolidation, and Browser-Safe Bergamot Manifest Subpath

## Status
planned

## Blocked by
- `01` — Extract `normalizeSaveEditorTranslationConfig` and `SaveEditorTranslationOrchestrator` to `@yumeshelf/translator`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Browser-Safe `@yumeshelf/translator/bergamot-manifest` Subpath**:
  - **Files:** **[NEW]** [packages/yume-translator/src/bergamot/manifest-browser.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/bergamot/manifest-browser.ts), **[MODIFY]** [packages/yume-translator/src/bergamot/model-manifest.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/bergamot/model-manifest.ts), **[MODIFY]** [packages/yume-translator/package.json](file:///d:/Projects/YumeShelf/packages/yume-translator/package.json), **[MODIFY]** [packages/yume-translator/tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tsup.config.ts), **[MODIFY]** [tsconfig.json](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [tsconfig.main.json](file:///d:/Projects/YumeShelf/tsconfig.main.json), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md)
  - Expose a zero-`node:*` subpath `@yumeshelf/translator/bergamot-manifest` exporting `planBergamotRoute`, `BERGAMOT_LANGUAGE_META` (the 25-language display/keyword catalog), `filterBergamotLanguages(languages, query)` (NFD diacritic-insensitive search), `COMMON_CJK_PAIRS`, `planMissingPresetPairIds(availablePairIds, installedPairIds, presetPairs?)`, and `runBoundedConcurrencyQueue(items, worker, options?: { concurrency?: number; signal?: AbortSignal })`.
- [ ] 2. **Deduplicate `BergamotModelPanel.tsx` & `BergamotLanguageCombobox.tsx`**:
  - **Files:** **[MODIFY]** [src/renderer/components/modals/BergamotModelPanel.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/BergamotModelPanel.tsx), **[MODIFY]** [src/renderer/components/modals/BergamotLanguageCombobox.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/BergamotLanguageCombobox.tsx)
  - Replace inline direct-vs-English-pivot route planning, `COMMON_CJK_PAIRS`, and inline worker-loop pooling in `BergamotModelPanel.tsx` (adding optional `batchConcurrency = 2` prop seam) with imports from `@yumeshelf/translator/bergamot-manifest`, preserving all existing DOM structure, CSS classes, i18n keys, and download/cancel interactions.
  - Replace the inline 25-language `BERGAMOT_LANGUAGE_META` table and `normalizeSearchText` helper in `BergamotLanguageCombobox.tsx` with `@yumeshelf/translator/bergamot-manifest`.
- [ ] 3. **Subpath Purity, Export Smoke & Modal Regression Tests**:
  - **Files:** **[NEW]** [packages/yume-translator/tests/bergamot-manifest-browser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/bergamot-manifest-browser.test.ts), **[NEW]** [packages/yume-translator/tests/exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/exports-smoke.test.ts)
  - Test route planning, CJK preset filtering, NFD language search, and `runBoundedConcurrencyQueue` (`concurrency: 1 | 2 | 4` and `AbortSignal` mid-flight cancellation), assert ESM/CJS export parity across all subpaths, and assert compiled `dist/bergamot-manifest.js` contains zero `node:` imports.

## Acceptance Criteria
- [ ] `@yumeshelf/translator/bergamot-manifest` compiles cleanly in Vite (`npm run build:vite`) with zero Node builtin imports, and `BergamotModelPanel.tsx` and `BergamotLanguageCombobox.tsx` no longer duplicate route planning, language tables, or worker-pool loops.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run compile:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/renderer/components/modals/SettingsSaveEditorTab.test.tsx src/renderer/components/modals/SettingsModal.test.tsx`.

## Verification Command
```bash
pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run compile:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/renderer/components/modals/SettingsSaveEditorTab.test.tsx src/renderer/components/modals/SettingsModal.test.tsx
```
