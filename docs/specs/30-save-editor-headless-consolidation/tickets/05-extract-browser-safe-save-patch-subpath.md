# 05 — Extract Browser-Safe `@yumeshelf/engine/save-patch` Subpath for Save-Patch DSL and Field Rules

## Epic
PRD: Save Editor & Folder Resolver Headless Consolidation into `@yumeshelf/engine`

## Status
planned

## Blocked by
- `02` — Export `isValidSaveUpdateKey`, Extract Metadata Loaders, and Collapse `formats/*` Wrappers

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Browser-Safe `@yumeshelf/engine/save-patch` Subpath (`save-patch-dsl`, Arithmetic Evaluator & Engine Field Classifiers)**:
  - **Files:** **[NEW]** [packages/yume-engine/src/save-patch/save-patch-dsl.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-patch/save-patch-dsl.ts) (Replaces: [src/renderer/save-editor/domain/save-patch-dsl.ts](file:///d:/Projects/YumeShelf/src/renderer/save-editor/domain/save-patch-dsl.ts)), **[NEW]** [packages/yume-engine/src/save-patch/arithmetic-expression.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-patch/arithmetic-expression.ts), **[NEW]** [packages/yume-engine/src/save-patch/field-classifiers.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-patch/field-classifiers.ts), **[NEW]** [packages/yume-engine/src/save-patch/index.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-patch/index.ts), **[MODIFY]** [packages/yume-engine/package.json](file:///d:/Projects/YumeShelf/packages/yume-engine/package.json), **[MODIFY]** [packages/yume-engine/tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/tsup.config.ts), **[MODIFY]** [tsconfig.json](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [tsconfig.main.json](file:///d:/Projects/YumeShelf/tsconfig.main.json), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md)
  - Relocate `YUMESHELF_SAVE_PATCHER_SKILL`, `parseAndResolveSavePatchPayload`, and all line-DSL / JSON-fallback delta evaluation logic into `packages/yume-engine/src/save-patch/save-patch-dsl.ts`.
  - Extract the pure recursive-descent arithmetic evaluator (`evaluateArithmeticExpression`) out of `SaveFieldInputs.tsx` into `packages/yume-engine/src/save-patch/arithmetic-expression.ts`.
  - Extract engine save-field semantic classifiers (`IMPORTANT_VARIABLE_IDS`, `isImportantField`, `isUnnamedField`, `isEmptyField`, `buildSaveFieldsExportJson`) out of `save-view-model.ts` into `packages/yume-engine/src/save-patch/field-classifiers.ts`.
  - Expose `./save-patch` in `packages/yume-engine/package.json` `exports`, `tsup.config.ts`, `tsconfig.json`, and `tsconfig.main.json` with **zero `node:*` imports** so Vite renderer bundles import `@yumeshelf/engine/save-patch` cleanly.
- [ ] 2. **Rewire Renderer Save Editor Consumers**:
  - **Files:** **[DELETE]** [src/renderer/save-editor/domain/save-patch-dsl.ts](file:///d:/Projects/YumeShelf/src/renderer/save-editor/domain/save-patch-dsl.ts), **[DELETE]** [src/renderer/save-editor/domain/save-patch-dsl.test.ts](file:///d:/Projects/YumeShelf/src/renderer/save-editor/domain/save-patch-dsl.test.ts), **[MODIFY]** [src/renderer/save-editor/components/SaveEditorAiDialog.tsx](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorAiDialog.tsx), **[MODIFY]** [src/renderer/save-editor/components/inputs/SaveFieldInputs.tsx](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/inputs/SaveFieldInputs.tsx), **[MODIFY]** [src/renderer/save-editor/domain/save-view-model.ts](file:///d:/Projects/YumeShelf/src/renderer/save-editor/domain/save-view-model.ts), **[MODIFY]** [src/renderer/save-editor/domain/save-view-model.test.ts](file:///d:/Projects/YumeShelf/src/renderer/save-editor/domain/save-view-model.test.ts)
  - Update `SaveEditorAiDialog.tsx`, `SaveFieldInputs.tsx`, and `save-view-model.ts` (keeping `save-view-model.ts` focused purely on 2D virtual grid row layout and UI filtering) to import from `@yumeshelf/engine/save-patch`.
- [ ] 3. **Package Subpath Contract & Browser-Safety Tests**:
  - **Files:** **[NEW]** [packages/yume-engine/tests/save-patch.test.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/save-patch.test.ts)
  - Port all `save-patch-dsl.test.ts` assertions plus arithmetic-expression and field-classifier unit tests into `packages/yume-engine/tests/save-patch.test.ts`, and assert that compiled `dist/save-patch.js` contains zero `node:` or `require('fs')` specifiers.

## Acceptance Criteria
- [ ] `@yumeshelf/engine/save-patch` exports `parseAndResolveSavePatchPayload`, `YUMESHELF_SAVE_PATCHER_SKILL`, `evaluateArithmeticExpression`, `isImportantField`, `isUnnamedField`, `isEmptyField`, and `buildSaveFieldsExportJson` with zero Node/React/DOM imports.
- [ ] `src/renderer/save-editor/domain/save-patch-dsl.ts` is deleted, `SaveFieldInputs.tsx` no longer embeds parser logic, and `npm run build:vite` succeeds without Node builtin externalization warnings.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/engine test && pnpm --filter @yumeshelf/engine typecheck && npm run compile:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/renderer/save-editor/`.

## Verification Command
```bash
pnpm --filter @yumeshelf/engine test && pnpm --filter @yumeshelf/engine typecheck && npm run compile:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/renderer/save-editor/
```
