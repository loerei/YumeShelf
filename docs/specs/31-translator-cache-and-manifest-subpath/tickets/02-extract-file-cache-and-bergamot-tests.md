# 02 — Extract `FileTranslationCache` (`@yumeshelf/translator/file-cache`) and Relocate Stranded Bergamot Tests

## Epic
PRD: Translator File Cache, Orchestrator Consolidation, and Browser-Safe Bergamot Manifest Subpath

## Status
planned

## Blocked by
- `01` — Extract `normalizeSaveEditorTranslationConfig` and `SaveEditorTranslationOrchestrator` to `@yumeshelf/translator`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Extract `FileTranslationCache` Behind `@yumeshelf/translator/file-cache`**:
  - **Files:** **[NEW]** [packages/yume-translator/src/file-cache/index.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/file-cache/index.ts) (Replaces: [src/main/save-editor/translation-cache.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-cache.ts)), **[MODIFY]** [packages/yume-translator/package.json](file:///d:/Projects/YumeShelf/packages/yume-translator/package.json), **[MODIFY]** [packages/yume-translator/tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tsup.config.ts), **[MODIFY]** [tsconfig.json](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [tsconfig.main.json](file:///d:/Projects/YumeShelf/tsconfig.main.json), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md)
  - Relocate `FileTranslationCache`, `DEFAULT_MAX_CACHE_ENTRIES_PER_LANG`, `TranslationCacheEntry`, `TranslationCacheStats`, and `ITranslationCacheFileSystem` (defaulting to a self-contained resilient Node FS adapter with exponential-backoff/`EXDEV` atomic rename) into `packages/yume-translator/src/file-cache/index.ts`.
  - Route quarantine and malformed-file diagnostics through optional `logger?: TranslationLogger` (defaulting to a no-op logger, zero direct `console.*` calls) and use a per-instance monotonic sequence suffix `${filePath}.corrupt.${now}.${++this.quarantineSequence}` so consecutive corrupt loads under identical timestamps never overwrite prior quarantined files.
  - Register `./file-cache` in `packages/yume-translator/package.json` `exports`, `tsup.config.ts`, `tsconfig.json`, and `tsconfig.main.json`.
- [ ] 2. **Decommission `src/main/save-editor/translation-cache.ts` & Relocate Stranded Bergamot Unit Tests**:
  - **Files:** **[DELETE]** [src/main/save-editor/translation-cache.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-cache.ts), **[DELETE]** [src/main/save-editor/translations.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translations.test.ts), **[NEW]** [packages/yume-translator/tests/bergamot-provider.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/bergamot-provider.test.ts) (Replaces: [src/main/save-editor/bergamot/bergamot-provider.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/bergamot-provider.test.ts)), **[NEW]** [packages/yume-translator/tests/model-manager.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/model-manager.test.ts) (Replaces: [src/main/save-editor/bergamot/model-manager.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/model-manager.test.ts)), **[DELETE]** [src/main/save-editor/bergamot/bergamot-provider.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/bergamot-provider.test.ts), **[DELETE]** [src/main/save-editor/bergamot/model-manager.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/model-manager.test.ts), **[NEW]** [packages/yume-translator/tests/file-translation-cache.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/file-translation-cache.test.ts), **[MODIFY]** [src/main.ts](file:///d:/Projects/YumeShelf/src/main.ts), **[MODIFY]** [src/main/save-editor/index.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts)
  - Update `src/main.ts` and `src/main/save-editor/index.ts` to import `FileTranslationCache` from `@yumeshelf/translator/file-cache` (passing `logger: translationLogger` in `src/main.ts`).
  - Move `bergamot-provider.test.ts`, `model-manager.test.ts`, and `FileTranslationCache` tests into `packages/yume-translator/tests/` adapted to `node:test` (`npm run test:translator`) importing exclusively from `../dist/*` public entrypoints.

## Acceptance Criteria
- [ ] `FileTranslationCache` is exported from `@yumeshelf/translator/file-cache` with zero `electron` or `src/` imports, zero direct `console.*` calls, and monotonic `.corrupt.<now>.<seq>` quarantine naming, while `dist/index.js` remains 100% free of `node:*` imports.
- [ ] `src/main/save-editor/translation-cache.ts` and the stranded `src/main/save-editor/bergamot/*.test.ts` files are deleted, and `pnpm --filter @yumeshelf/translator test` executes all relocated Bergamot and file-cache suites.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/ipc/controllers/save-editor.controller.test.ts src/main/ipc/controllers/bergamot.controller.test.ts`.

## Verification Command
```bash
pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/ipc/controllers/save-editor.controller.test.ts src/main/ipc/controllers/bergamot.controller.test.ts
```
