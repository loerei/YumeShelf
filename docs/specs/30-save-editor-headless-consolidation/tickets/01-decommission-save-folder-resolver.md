# 01 — Port Proton/Wine Discovery to `@yumeshelf/engine` and Decommission `src/main/save-folder-resolver/`

## Epic
PRD: Save Editor & Folder Resolver Headless Consolidation into `@yumeshelf/engine`

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Upgrade `@yumeshelf/engine` `NodeFileSystemProvider`, `InMemoryFileSystem`, and Engine-Type Mappers**:
  - **Files:** **[MODIFY]** [packages/yume-engine/src/fs/node-fs-provider.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/fs/node-fs-provider.ts), **[NEW]** [packages/yume-engine/src/save-resolver/engine-taxonomy.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-resolver/engine-taxonomy.ts) (Replaces: [src/main/save-folder-resolver/index.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/index.ts)), **[MODIFY]** [packages/yume-engine/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts), **[MODIFY]** [packages/yume-engine/src/types.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/types.ts), **[MODIFY]** [packages/yume-engine/package.json](file:///d:/Projects/YumeShelf/packages/yume-engine/package.json)
  - Add `"sideEffects": false` to `packages/yume-engine/package.json`.
  - Upgrade `NodeFileSystemProvider.getWinePrefixRoots(exeDir?)` and `getWineAppDataPaths(prefix, kind)` to support `WINEPREFIX`, `~/.wine`, Steam (`~/.steam/steam/steamapps/compatdata/*/pfx`, `$XDG_DATA_HOME/Steam/...`), Flatpak Steam (`~/.var/app/com.valvesoftware.Steam/...`), and `exeDir` `/drive_c` ancestor extraction, normalizing both prefix roots and `<prefix>/drive_c/users/<user>/AppData/{Roaming,Local,LocalLow}` layouts over `IEnvironmentPaths` / injected env map and `targetPlatform` without reading entire binaries into RAM (`open()` uses positional `FileHandle.read`, and `stat()` preserves real `size` and `mtimeMs`).
  - Export `GameEngineType`, `ResolvedSaveDirectory`, `profileToEngineType`, `mapStrategyToEngineType`, and `resolveGameSaveFolder(exePath, options?)` from `@yumeshelf/engine` using explicit named exports (`0` `any`, `0` `console.log` calls; accept optional `EngineLogger`).
- [ ] 2. **Delete `src/main/save-folder-resolver/` and Rewire Main-Process Callers**:
  - **Files:** **[DELETE]** [src/main/save-folder-resolver/index.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/index.ts), **[DELETE]** [src/main/save-folder-resolver/fs-provider.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/fs-provider.ts), **[DELETE]** [src/main/save-folder-resolver/types.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/types.ts), **[DELETE]** [src/main/save-folder-resolver/save-folder-resolver.test.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/save-folder-resolver.test.ts), **[MODIFY]** [src/main.ts](file:///d:/Projects/YumeShelf/src/main.ts), **[MODIFY]** [src/main/save-editor/index.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts), **[MODIFY]** [src/main/ipc/controllers/save-editor.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.ts)
  - Delete `src/main/save-folder-resolver/` completely and rewire `src/main.ts`, `save-editor/index.ts`, and `save-editor.controller.ts` to call `resolveGameSaveFolder` / `NodeFileSystemProvider` from `@yumeshelf/engine` directly, eliminating the broken `unifiedFs: any` shim.
- [ ] 3. **Port Cross-Platform Save-Folder Tests to `@yumeshelf/engine`**:
  - **Files:** **[NEW]** [packages/yume-engine/tests/save-folder-discovery.test.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/save-folder-discovery.test.ts), **[MODIFY]** [tests/save-folder-resolver-cross-platform.test.js](file:///d:/Projects/YumeShelf/tests/save-folder-resolver-cross-platform.test.js)
  - Port all behavioral test cases from `save-folder-resolver.test.ts` into `packages/yume-engine/tests/save-folder-discovery.test.ts` importing exclusively from `../dist/index.js`, adding explicit regression assertions that Mach-O magic inspection succeeds (`stat.size >= 4`) and positional `open().read(0, 8192)` never reads full multi-megabyte binaries.
  - Update `tests/save-folder-resolver-cross-platform.test.js` to import from `@yumeshelf/engine`.

## Acceptance Criteria
- [ ] `src/main/save-folder-resolver/` is deleted, and `@yumeshelf/engine` resolves Windows, Linux/Proton/Wine (`compatdata/*/pfx` + `drive_c`), macOS (`.app` / Mach-O with accurate `stat.size`), and user-override save folders with zero `unifiedFs: any` shims and zero full-file `readFile('binary')` buffering.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/engine test && pnpm --filter @yumeshelf/engine typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/ipc/controllers/save-editor.controller.test.ts && node --test tests/save-folder-resolver-cross-platform.test.js`.

## Verification Command
```bash
pnpm --filter @yumeshelf/engine test && pnpm --filter @yumeshelf/engine typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/ipc/controllers/save-editor.controller.test.ts && node --test tests/save-folder-resolver-cross-platform.test.js
```
