# 02 — Scaffold `@yumeshelf/library` With Browser-Safe Identity Subpath and Cached `CategoryStore`

## Epic
PRD: Headless Library Catalog, Category Tree, and MultiOS Game Runner Package (`@yumeshelf/library`)

## Status
planned

## Blocked by
- `01` — Extract Platform-Aware Directory Scanner and Engine Title Resolvers to `@yumeshelf/engine`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Scaffold `packages/yume-library/` & Browser-Safe `@yumeshelf/library/identity` Subpath**:
  - **Files:** **[NEW]** [packages/yume-library/package.json](file:///d:/Projects/YumeShelf/packages/yume-library/package.json), **[NEW]** [packages/yume-library/tsconfig.json](file:///d:/Projects/YumeShelf/packages/yume-library/tsconfig.json), **[NEW]** [packages/yume-library/tsconfig.test.json](file:///d:/Projects/YumeShelf/packages/yume-library/tsconfig.test.json), **[NEW]** [packages/yume-library/tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-library/tsup.config.ts), **[NEW]** [packages/yume-library/src/errors.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/errors.ts), **[NEW]** [packages/yume-library/src/identity/index.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/identity/index.ts) (Replaces: identity logic in [src/main/library-state/continuity.ts](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts) and [src/renderer/game-annotations.ts](file:///d:/Projects/YumeShelf/src/renderer/game-annotations.ts)), **[NEW]** [packages/yume-library/src/vfs.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/vfs.ts), **[NEW]** [packages/yume-library/src/node.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/node.ts), **[MODIFY]** [package.json](file:///d:/Projects/YumeShelf/package.json), **[MODIFY]** [tsconfig.json](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [tsconfig.main.json](file:///d:/Projects/YumeShelf/tsconfig.main.json), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md)
  - Configure `@yumeshelf/library` (`"sideEffects": false`, dual ESM/CJS exports for `.`, `./identity`, and `./node`) and wire root `package.json` (`dependencies`, `build:library`, `build:main`, `test:library`, `build.files`), `tsconfig.json`, `tsconfig.main.json`, and `packages/README.md`.
  - Implement branded identifier types (`GameKey`, `LogicalGameId`, `InstanceId`) and canonical identity/duplicate-signature builders in `@yumeshelf/library/identity` (`0` `node:*` imports):
    - Support `(RJ|VJ|BJ|RE)\d{6,8}` product codes consistently across `buildContinuitySignature` and `buildDuplicateSignature`.
    - Preserve NFC Unicode letters (`/[^\p{L}\p{N}]+/gu`, allowing 2-char CJK stems) and strip `.app` alongside `.exe|.x86_64|.x86|.appimage|.sh`.
    - Accept `targetPlatform?: PlatformInput` in `annotateGamesForDisplay`, preserving POSIX path case on `'linux'` while case-folding on `'win32'` / `'darwin'`.
- [ ] 2. **Extract Headless `CategoryStore` With Active In-Memory Read Caching & Deduplicate `src/renderer/game-annotations.ts`**:
  - **Files:** **[NEW]** [packages/yume-library/src/categories/tree-utils.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/categories/tree-utils.ts) (Replaces: [src/main/category-state/tree-utils.ts](file:///d:/Projects/YumeShelf/src/main/category-state/tree-utils.ts)), **[NEW]** [packages/yume-library/src/categories/category-store.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/categories/category-store.ts) (Replaces: [src/main/category-state/index.ts](file:///d:/Projects/YumeShelf/src/main/category-state/index.ts)), **[NEW]** [packages/yume-library/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/index.ts), **[DELETE]** [src/main/category-state/tree-utils.ts](file:///d:/Projects/YumeShelf/src/main/category-state/tree-utils.ts), **[MODIFY]** [src/main/category-state/index.ts](file:///d:/Projects/YumeShelf/src/main/category-state/index.ts), **[MODIFY]** [src/renderer/game-annotations.ts](file:///d:/Projects/YumeShelf/src/renderer/game-annotations.ts)
  - Implement `CategoryStore` in `@yumeshelf/library` using a Discriminated Union lifecycle state (`unloaded | ready | degraded`), returning immutable snapshots from `cachedState` on subsequent reads without disk re-reads, indexing `assignments` with `Set` membership for $O(1)$ removal checks, and eliminating all `any` annotations.
  - Reduce `src/main/category-state/index.ts` to a thin host factory delegating to `CategoryStore` + `NodeLibraryFileSystem`, and rewire `src/renderer/game-annotations.ts` to delegate directly to `@yumeshelf/library/identity`.
- [ ] 3. **Identity Parity, Cached `CategoryStore` & Browser-Safety Tests**:
  - **Files:** **[NEW]** [packages/yume-library/tests/identity-and-annotations.test.ts](file:///d:/Projects/YumeShelf/packages/yume-library/tests/identity-and-annotations.test.ts), **[NEW]** [packages/yume-library/tests/category-store.test.ts](file:///d:/Projects/YumeShelf/packages/yume-library/tests/category-store.test.ts), **[NEW]** [packages/yume-library/tests/exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-library/tests/exports-smoke.test.ts), **[MODIFY]** [src/renderer/game-annotations.test.ts](file:///d:/Projects/YumeShelf/src/renderer/game-annotations.test.ts)
  - Verify `VJ012345` / `BJ012345` / `RE012345` and pure Japanese/CJK titles produce deterministic continuity and duplicate signatures, Linux ext4 case-sensitive library roots (`/Games` vs `/games`) do not collide, `CategoryStore` reads disk only once across repeated `getCategoryTree()` calls, and `dist/identity.js` contains zero `node:` imports.

## Acceptance Criteria
- [ ] `@yumeshelf/library` and `@yumeshelf/library/identity` build cleanly with `"sideEffects": false`, zero `electron`/`src/` imports, zero `any`, and zero `node:*` imports in `dist/identity.js`.
- [ ] `CategoryStore` serves repeated reads from in-memory cache without redundant `fs.readFile` calls, and `src/renderer/game-annotations.ts` shares `@yumeshelf/library/identity` with Unicode CJK and MultiOS parity.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/library test && pnpm --filter @yumeshelf/library typecheck && npm run build:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/renderer/game-annotations.test.ts && node --test tests/category-state.test.js tests/category-state-concurrency.test.js tests/game-annotations.test.js`.

## Verification Command
```bash
pnpm --filter @yumeshelf/library test && pnpm --filter @yumeshelf/library typecheck && npm run build:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/renderer/game-annotations.test.ts && node --test tests/category-state.test.js tests/category-state-concurrency.test.js tests/game-annotations.test.js
```
