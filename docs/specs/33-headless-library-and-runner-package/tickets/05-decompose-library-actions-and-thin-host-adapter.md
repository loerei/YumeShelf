# 05 — Decompose Domain Actions, Fix Primary-Instance Targeting, and Cut Over `src/main/` to Thin Host Adapter

## Epic
PRD: Headless Library Catalog, Category Tree, and MultiOS Game Runner Package (`@yumeshelf/library`)

## Status
planned

## Blocked by
- `04` — Extract Strictly Typed Migrations, Bounded `LibraryLoader`, and Cached `LibraryStore`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Decompose 1,477-Line `actions.ts` Into Cohesive `@yumeshelf/library` Modules & Fix Primary-Instance Targeting**:
  - **Files:** **[NEW]** [packages/yume-library/src/actions/game-metadata-actions.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/actions/game-metadata-actions.ts), **[NEW]** [packages/yume-library/src/actions/game-addons-actions.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/actions/game-addons-actions.ts), **[NEW]** [packages/yume-library/src/actions/playtime-actions.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/actions/playtime-actions.ts), **[NEW]** [packages/yume-library/src/actions/manual-game-importer.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/actions/manual-game-importer.ts), **[MODIFY]** [packages/yume-library/src/catalog/config-manager.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/catalog/config-manager.ts), **[MODIFY]** [packages/yume-library/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/index.ts)
  - Decompose `actions.ts` into focused headless modules (`0` `any`, sanitized `LibraryLogger`):
    - `game-metadata-actions.ts`: `renameGame`, `toggleFavorite`, `getGameRecord`, `setSaveFolderOverride`, `getGameEs3Password`, and `setGameEs3Password`—resolving multi-instance logical groups deterministically via `choosePrimaryRecord` instead of breaking on the first arbitrary `Object.entries(games)` key, and keeping non-secret game-asset `es3Password` directly on `StoredGameRecord` in `library_db.json` (preserving IPC `GameEntry` omission and log redaction).
    - `game-addons-actions.ts`: `setGameAddonConfig`, `removeGameAddonConfig`, `pruneAddonFromAllGames`.
    - `playtime-actions.ts`: `addPlaytime` and `finalizeTrackedSession` using a cached `Set<string>` over `committedSessionIds` ($O(1)$ membership check instead of `Array.includes`) and an indexed logical-group lookup map instead of rebuilding `buildLogicalGames` linearly on every accrual tick.
    - `manual-game-importer.ts`: pure `addManualGameCore` over `ILibraryFileSystem` + `@yumeshelf/engine` bundle inspection.
    - Move `setFolderAlias` into `config-manager.ts` (eliminating duplicated alias validation between `actions.ts` and `config.ts`).
- [ ] 2. **Shrink `src/main/library-state/` to Thin Electron `dialog` Host Adapter & Port Action Test Suites**:
  - **Files:** **[DELETE]** [src/main/library-state/actions.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts), **[DELETE]** [src/main/library-state/scanner.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts), **[DELETE]** [src/main/library-state/scanner.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.test.ts), **[DELETE]** [src/main/library-state/actions-addons.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-addons.test.ts), **[DELETE]** [src/main/library-state/actions-alias.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-alias.test.ts), **[DELETE]** [src/main/library-state/actions-favorite.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-favorite.test.ts), **[DELETE]** [src/main/library-state/actions-logical-group.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-logical-group.test.ts), **[DELETE]** [src/main/library-state/actions-manual-game.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-manual-game.test.ts), **[DELETE]** [src/main/library-state/actions-playtime.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-playtime.test.ts), **[MODIFY]** [src/main/library-state/index.ts](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts), **[NEW]** [packages/yume-library/tests/actions.test.ts](file:///d:/Projects/YumeShelf/packages/yume-library/tests/actions.test.ts)
  - Reduce `src/main/library-state/index.ts` to a ~70-line Electron host adapter wiring `dialog.showOpenDialog` (`FolderPickerPort` + manual-game file/`.app` picker), `NodeLibraryFileSystem`, and sanitized `LibraryLogger` (`0` `any`), keeping save-editor ES3 key reads wired to `library_db.json` (zero `EncryptedJsonVault` indirection).
  - Port all `actions-*.test.ts` assertions into `packages/yume-library/tests/actions.test.ts` (adding duplicate-instance `choosePrimaryRecord` targeting assertions for `getGameRecord`, `setSaveFolderOverride`, and `setGameEs3Password`, plus verifying `es3Password` remains persisted on `StoredGameRecord` in `library_db.json` while omitted from `GameEntry`).

## Acceptance Criteria
- [ ] `src/main/library-state/` contains only the thin `index.ts` Electron `dialog` host adapter (`0` `any`), while all catalog, migration, category, runner, and action logic resides in `@yumeshelf/library` (`0` `electron` or `src/` imports).
- [ ] `getGameRecord`, `setSaveFolderOverride`, and `setGameEs3Password` target `choosePrimaryRecord` consistently across duplicate groups, while game-asset `es3Password` stays persisted in `library_db.json` (zero `EncryptedJsonVault` migration) and omitted from emitted `GameEntry` payloads.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/library test && pnpm --filter @yumeshelf/library typecheck && npm run build:main && npm run typecheck && npm run test:unit`.

## Verification Command
```bash
pnpm --filter @yumeshelf/library test && pnpm --filter @yumeshelf/library typecheck && npm run build:main && npm run typecheck && npm run test:unit
```
