# 03 — Extract and Harden MultiOS `GameRunnerManager` Into `@yumeshelf/library`

## Epic
PRD: Headless Library Catalog, Category Tree, and MultiOS Game Runner Package (`@yumeshelf/library`)

## Status
planned

## Blocked by
- `02` — Scaffold `@yumeshelf/library` With Browser-Safe Identity Subpath and Cached `CategoryStore`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **MultiOS `GameRunnerManager` in `@yumeshelf/library` (`darwin` Support, XDG Seams, Async VFS & Cache Invalidation)**:
  - **Files:** **[NEW]** [packages/yume-library/src/runner/types.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/runner/types.ts) (Replaces: [src/main/game-runner/types.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/types.ts)), **[NEW]** [packages/yume-library/src/runner/detector.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/runner/detector.ts) (Replaces: [src/main/game-runner/detector.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/detector.ts)), **[NEW]** [packages/yume-library/src/runner/resolver.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/runner/resolver.ts) (Replaces: [src/main/game-runner/resolver.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/resolver.ts)), **[NEW]** [packages/yume-library/src/runner/runner-manager.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/runner/runner-manager.ts) (Replaces: [src/main/game-runner/index.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/index.ts)), **[MODIFY]** [packages/yume-library/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-library/src/index.ts)
  - Extend `ResolvedLaunchParameters.targetPlatform` to `'windows' | 'linux' | 'macos'`.
  - Fix macOS (`darwin`) runner detection and launch resolution: register native macOS `.app` bundle (resolving inner `Contents/MacOS/<executable>` via `AppBundleInspector`) and Mach-O binary execution on `darwin`, plus optional macOS Wine/CrossOver/Whisky runner discovery paths (`~/Library/Application Support/com.isaacmarovitz.Whisky/Libraries/Wine/bin/wine64`, `/Applications/CrossOver.app/...`, `/opt/homebrew/bin/wine64`, `/usr/local/bin/wine64`) instead of scanning Linux Flatpak/`/usr/bin/wine` paths or misclassifying `.app` bundles on `darwin` as Windows `'wine'` targets.
  - Route Linux runner discovery (`Proton`, `Lutris`, `Heroic`) through injected `IEnvironmentPaths` / `XDG_DATA_HOME` & `XDG_CONFIG_HOME` over async `ILibraryFileSystem` (zero synchronous `fsSync.*` calls, sanitized `LibraryLogger` warnings).
  - Invalidate `cachedRunners` inside `updateSettings` whenever `customRunners` changes, and export all types/classes via explicit named exports (`0` `export *`).
- [ ] 2. **Decommission `src/main/game-runner/` & Persist `runnerSettings` in `LibraryConfig`**:
  - **Files:** **[DELETE]** [src/main/game-runner/types.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/types.ts), **[DELETE]** [src/main/game-runner/detector.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/detector.ts), **[DELETE]** [src/main/game-runner/resolver.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/resolver.ts), **[DELETE]** [src/main/game-runner/index.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/index.ts), **[MODIFY]** [src/shared/types/game.ts](file:///d:/Projects/YumeShelf/src/shared/types/game.ts), **[MODIFY]** [src/main/library-state/scanner.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts), **[MODIFY]** [src/main/playtime-session-manager.ts](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts), **[MODIFY]** [src/main/ipc/controllers/library.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/library.controller.ts)
  - Add normalized `runnerSettings?: GlobalRunnerSettings` to `LibraryConfig`, delete `src/main/game-runner/*`, and wire `playtime-session-manager.ts` and `library.controller.ts` to `@yumeshelf/library`'s `GameRunnerManager` backed by persisted `LibraryConfig.runnerSettings`.
- [ ] 3. **In-Memory MultiOS Runner Tests (`win32`, `linux` XDG, `darwin` `.app`/Mach-O)**:
  - **Files:** **[NEW]** [packages/yume-library/tests/game-runner.test.ts](file:///d:/Projects/YumeShelf/packages/yume-library/tests/game-runner.test.ts), **[MODIFY]** [tests/game-runner.test.js](file:///d:/Projects/YumeShelf/tests/game-runner.test.js)
  - Test native Windows `.exe`, Linux ELF/`AppImage`/`.sh` + custom `XDG_DATA_HOME` Proton/Wine resolution, macOS `.app` bundle & Mach-O native resolution + macOS Windows-`.exe`-via-Wine resolution, and `updateSettings({ customRunners })` immediate cache invalidation.

## Acceptance Criteria
- [ ] `src/main/game-runner/` is deleted, and `GameRunnerManager` resides in `@yumeshelf/library` with `'windows' | 'linux' | 'macos'` support, `XDG_DATA_HOME`/`XDG_CONFIG_HOME` compliance, zero synchronous `fsSync` calls, immediate `cachedRunners` invalidation on `updateSettings`, and durable `LibraryConfig.runnerSettings` storage.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/library test && pnpm --filter @yumeshelf/library typecheck && npm run compile:main && npm run typecheck && node --test tests/game-runner.test.js`.

## Verification Command
```bash
pnpm --filter @yumeshelf/library test && pnpm --filter @yumeshelf/library typecheck && npm run compile:main && npm run typecheck && node --test tests/game-runner.test.js
```
