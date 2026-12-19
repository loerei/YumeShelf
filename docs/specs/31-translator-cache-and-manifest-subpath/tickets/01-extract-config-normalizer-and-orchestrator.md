# 01 — Extract `normalizeSaveEditorTranslationConfig` and `SaveEditorTranslationOrchestrator` to `@yumeshelf/translator`

## Epic
PRD: Translator File Cache, Orchestrator Consolidation, and Browser-Safe Bergamot Manifest Subpath

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Canonical Config Normalizer & Headless `SaveEditorTranslationOrchestrator` in `@yumeshelf/translator`**:
  - **Files:** **[NEW]** [packages/yume-translator/src/config-normalizer.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/config-normalizer.ts), **[NEW]** [packages/yume-translator/src/orchestrator.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/orchestrator.ts) (Replaces: [src/main/save-editor/translation-orchestrator.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.ts)), **[MODIFY]** [packages/yume-translator/src/types.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/types.ts), **[MODIFY]** [packages/yume-translator/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/src/index.ts)
  - Move `normalizeSaveEditorTranslationConfig` and Bergamot idle-timeout bounds (`BERGAMOT_MIN_IDLE_TIMEOUT_MS`, `BERGAMOT_MAX_IDLE_TIMEOUT_MS`, `BERGAMOT_DEFAULT_IDLE_TIMEOUT_MS`) out of `src/main/library-state/scanner.ts` into `packages/yume-translator/src/config-normalizer.ts` (`0` `node:*` imports).
  - Relocate `SaveEditorTranslationOrchestrator` and `createSaveEditorTranslationOrchestrator` into `packages/yume-translator/src/orchestrator.ts` depending strictly on narrow ports (`TranslationSecretStorePort`, `TranslationCacheWithStatsPort`, `SaveEditorTranslationOrchestratorLibraryPort`), injecting operational governance parameters (`periodicFlushChunks = 10`, `periodicFlushMs = 10_000`, `defaultTestTimeoutMs = 15_000`, `sanitizeErrorMessage?: (msg: string) => string`) via `SaveEditorTranslationOrchestratorOptions` with zero `src/` or `node:*` imports.
- [ ] 2. **Rewire Main Process & Scanner Callers**:
  - **Files:** **[DELETE]** [src/main/save-editor/translation-orchestrator.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.ts), **[DELETE]** [src/main/save-editor/translation-orchestrator.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-orchestrator.test.ts), **[MODIFY]** [src/main.ts](file:///d:/Projects/YumeShelf/src/main.ts), **[MODIFY]** [src/main/library-state/scanner.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts), **[MODIFY]** [src/main/ipc/controllers/save-editor.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.ts), **[MODIFY]** [src/main/ipc/types.ts](file:///d:/Projects/YumeShelf/src/main/ipc/types.ts)
  - Delete `src/main/save-editor/translation-orchestrator.ts`, pass `sanitizeErrorMessage: sanitizeUserPaths` in `src/main.ts`, and delegate `normalizeSaveEditorTranslationConfig` in `scanner.ts` directly to `@yumeshelf/translator`.
- [ ] 3. **Headless Orchestrator & Config Normalizer Tests**:
  - **Files:** **[NEW]** [packages/yume-translator/tests/orchestrator.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/orchestrator.test.ts), **[NEW]** [packages/yume-translator/tests/config-normalizer.test.ts](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/config-normalizer.test.ts)
  - Port all `translation-orchestrator.test.ts` cases to `packages/yume-translator/tests/orchestrator.test.ts` over `../dist/index.js`, adding millisecond-threshold tests for injected `periodicFlushChunks`, `periodicFlushMs`, and `defaultTestTimeoutMs` plus `@ts-expect-error` option-bag excess-property checks.

## Acceptance Criteria
- [ ] `SaveEditorTranslationOrchestrator` and `normalizeSaveEditorTranslationConfig` are exported from `@yumeshelf/translator` with zero `node:*`, `electron`, or `src/` imports and injectable flush/timeout options.
- [ ] `src/main/save-editor/translation-orchestrator.ts` is deleted and all main-process callers compile cleanly against `@yumeshelf/translator`.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/library-state/config.test.ts src/main/ipc/controllers/save-editor.controller.test.ts`.

## Verification Command
```bash
pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/library-state/config.test.ts src/main/ipc/controllers/save-editor.controller.test.ts
```
