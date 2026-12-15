# 02 - Thin Electron Adapter Cutover, Rust Crate Relocation & Packaging/CI Parity

## Epic
PRD: `playtime-helper` Workspace Package Extraction (Epic 21)

## Status
planned

## Blocked by
- `01` - Extract Headless `@yumeshelf/playtime` TypeScript Package

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Cut Over `src/main/` Playtime Modules to Thin Electron Adapters**:
  - **Files:** **[MODIFY]** [`src/main/playtime-session-manager.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts), **[MODIFY]** [`src/main/playtime-helper-paths.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-helper-paths.ts), **[DELETE]** [`src/main/playtime-session-manager/journal.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/journal.ts), **[DELETE]** [`src/main/playtime-session-manager/injector.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/injector.ts)
  - Replace the monolithic implementation in `src/main/playtime-session-manager.ts` with a thin Electron host adapter delegating to `createHeadlessPlaytimeSessionManager<ResolvedLaunchParameters>` from `@yumeshelf/playtime`, preserving the exact exported types (`PlaytimeSessionManager`, `PlaytimeSessionManagerOptions`, `SessionLifecycleHook`, `SessionLaunchHookContext`, `SessionBeforeLaunchResult`) and factory signature (`createPlaytimeSessionManager({ app, BrowserWindow, libraryState, ... })`) without internal casts so `src/main.ts`, `src/main/addons/addon-host-service.ts`, `.devutil/simulate-startup.cjs`, and existing tests require zero call-site signature changes.
  - Wire Electron-only host responsibilities in the adapter:
    - Derive `sessionsDir` (`path.join(app.getPath('userData'), 'playtime-sessions')`) and `helperLogPath` (`path.join(app.getPath('userData'), 'playtime-helper.log')`).
    - Forward `onGameStopped` -> `BrowserWindow.getAllWindows()` `'game-stopped'` and `onPlaytimeUpdated` -> `'game-playtime-updated'` (skipping destroyed windows).
    - Bridge `finalizeSession` to `libraryState.finalizeTrackedSession(...)`.
    - Inject a path-sanitizing `PlaytimeLogger` using `sanitizeUserPaths` and `extractSanitizedCauseChain` from `../shared/path-sanitizer`: `PlaytimeLogger.error(message, meta)` logs `` `[PLAYTIME][SESSIONS] ${sanitizeUserPaths(message)}` ``, maps `meta.gameKey`, `meta.sessionId`, and `meta.reason` through `sanitizeUserPaths` (when defined), maps `meta.error` through `extractSanitizedCauseChain` into `errorChain`, omits raw `meta.error` and raw `meta.filePath` from the emitted console payload, and preserves `phase` so `[PLAYTIME][SESSIONS]` info and error log shapes (including `phase: 'launch-rollback'` / `'session-terminated'` and `errorChain`) remain identical to `addon-session-hooks.test.ts` assertions.
    - Support existing test injection overrides (`fs`, `retryDelayMs`, `spawnHelper`, `writeSessionJournal`).
  - Reduce `src/main/playtime-helper-paths.ts` to a thin wrapper delegating to `@yumeshelf/playtime` path functions with `getRepoRoot()` (resolving dev helper builds under `packages/yume-playtime/native/target/release/` and packaged builds under `path.join(resourcesPath, 'native', 'playtime-helper', getHelperExeName(platform))`), preserving all exported functions for `tests/playtime-helper-paths.test.js`.

- [ ] 2. **Relocate Rust `playtime-helper` Crate & Update Packaging, Build Scripts, and CI**:
  - **Files:** **[NEW]** [`packages/yume-playtime/native/Cargo.toml`](file:///d:/Projects/YumeShelf/packages/yume-playtime/native/Cargo.toml) (Replaces: [`native/playtime-helper/Cargo.toml`](file:///d:/Projects/YumeShelf/native/playtime-helper/Cargo.toml)), **[NEW]** [`packages/yume-playtime/native/Cargo.lock`](file:///d:/Projects/YumeShelf/packages/yume-playtime/native/Cargo.lock) (Replaces: [`native/playtime-helper/Cargo.lock`](file:///d:/Projects/YumeShelf/native/playtime-helper/Cargo.lock)), **[NEW]** [`packages/yume-playtime/native/src/main.rs`](file:///d:/Projects/YumeShelf/packages/yume-playtime/native/src/main.rs) (Replaces: [`native/playtime-helper/src/main.rs`](file:///d:/Projects/YumeShelf/native/playtime-helper/src/main.rs), moving all files under `native/playtime-helper/src/`), **[DELETE]** [`native/playtime-helper/`](file:///d:/Projects/YumeShelf/native/playtime-helper/), **[MODIFY]** [`scripts/ensure-playtime-helper.js`](file:///d:/Projects/YumeShelf/scripts/ensure-playtime-helper.js), **[MODIFY]** [`scripts/ensure-playtime-helper-universal.js`](file:///d:/Projects/YumeShelf/scripts/ensure-playtime-helper-universal.js), **[MODIFY]** [`package.json`](file:///d:/Projects/YumeShelf/package.json), **[MODIFY]** [`.gitignore`](file:///d:/Projects/YumeShelf/.gitignore), **[MODIFY]** [`.github/workflows/test.yml`](file:///d:/Projects/YumeShelf/.github/workflows/test.yml), **[MODIFY]** [`.github/workflows/release.yml`](file:///d:/Projects/YumeShelf/.github/workflows/release.yml), **[MODIFY]** [`README.md`](file:///d:/Projects/YumeShelf/README.md)
  - Move the Rust crate cleanly via `git mv` (`Cargo.toml`, `Cargo.lock`, `src/`) into `packages/yume-playtime/native/` (do not commit `target/`).
  - Update `scripts/ensure-playtime-helper.js` and `scripts/ensure-playtime-helper-universal.js` (`helperProjectDir` and `DEFAULT_HELPER_RELEASE_PATH`) to `packages/yume-playtime/native`.
  - Update root `package.json`:
    - Add `"packages/yume-playtime/dist/**/*"` and `"packages/yume-playtime/package.json"` to `build.files`.
    - Update `build.win.extraResources`, `build.mac.extraResources`, and `build.linux.extraResources` `from` paths to `packages/yume-playtime/native/target/release/playtime-helper[.exe]` while keeping `to` unchanged (`native/playtime-helper/playtime-helper[.exe]`).
  - Update `.gitignore` (`native/playtime-helper/target/` -> `packages/yume-playtime/native/target/`).
  - Update `.github/workflows/test.yml` to build and test `@yumeshelf/playtime`, and update `Swatinem/rust-cache@v2` `workspaces` and `cargo test --manifest-path` to `packages/yume-playtime/native`.
  - Update `.github/workflows/release.yml` across all 3 jobs (`build-windows`, `build-linux`, `build-macos`) so `Swatinem/rust-cache@v2` `workspaces` points to `"packages/yume-playtime/native -> packages/yume-playtime/native/target"`.
  - Update the directory tree line in `README.md` if it still references `native/playtime-helper/`.

- [ ] 3. **Update Adapter & Packaging Test Parity**:
  - **Files:** **[MODIFY]** [`src/main/playtime-session-manager/addon-session-hooks.test.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/addon-session-hooks.test.ts), **[MODIFY]** [`tests/game-runner.test.js`](file:///d:/Projects/YumeShelf/tests/game-runner.test.js), **[MODIFY]** [`tests/playtime-session-manager.test.js`](file:///d:/Projects/YumeShelf/tests/playtime-session-manager.test.js), **[MODIFY]** [`tests/playtime-helper-paths.test.js`](file:///d:/Projects/YumeShelf/tests/playtime-helper-paths.test.js), **[MODIFY]** [`tests/linux-packaging.test.js`](file:///d:/Projects/YumeShelf/tests/linux-packaging.test.js), **[MODIFY]** [`tests/macos-packaging.test.js`](file:///d:/Projects/YumeShelf/tests/macos-packaging.test.js), **[MODIFY]** [`tests/release-artifacts.test.js`](file:///d:/Projects/YumeShelf/tests/release-artifacts.test.js)
  - Update `addon-session-hooks.test.ts`, `tests/game-runner.test.js`, and `tests/playtime-session-manager.test.js` imports of `writeSessionJournal`, `SessionJournal`, `isTransientSessionReadError`, and `normalizeSessionJournal` from deleted `./journal` / `../dist/main/playtime-session-manager/journal` -> `@yumeshelf/playtime`.
  - Update `tests/playtime-helper-paths.test.js` to assert that `getNativeHelperProjectDir()` ends with `path.join('packages', 'yume-playtime', 'native')` and that `getNativeHelperReleasePath(platform)` and dev-mode `resolvePlaytimeHelperPath({ app: { isPackaged: false }, platform })` equal `path.join(getNativeHelperProjectDir(), 'target', 'release', getHelperExeName(platform))` (preserving all existing assertions without relaxation).
  - Update `tests/linux-packaging.test.js` (`helperResource.from === 'packages/yume-playtime/native/target/release/playtime-helper'`), `tests/macos-packaging.test.js` (`helperResource.from` and `DEFAULT_HELPER_RELEASE_PATH`), and `tests/release-artifacts.test.js` (`helperResource.from`, `winHelper.from`) to assert `packages/yume-playtime/native/target/release/playtime-helper[.exe]` while keeping `extraResources.to` assertions unchanged (`native/playtime-helper/playtime-helper[.exe]`).

- [ ] 4. **Clean-Dist Decommissioning Verification**:
  - Remove orphaned `dist/main/playtime-session-manager` before running `pnpm run build:main && pnpm run test:unit` so stale compiled files from deleted `journal.ts` / `injector.ts` cannot mask missing caller updates locally.

## Acceptance Criteria
- [ ] `src/main/playtime-session-manager.ts` and `src/main/playtime-helper-paths.ts` are thin adapters delegating to `@yumeshelf/playtime`, and `src/main/playtime-session-manager/{journal.ts,injector.ts}` and `native/playtime-helper/` are removed.
- [ ] `pnpm run ensure:playtime-helper` builds `packages/yume-playtime/native/target/release/playtime-helper[.exe]` and `cargo test --manifest-path packages/yume-playtime/native/Cargo.toml` passes.
- [ ] `pnpm run verify:deps` resolves `@yumeshelf/playtime` cleanly with zero missing transitive dependencies.
- [ ] All Vitest and Node test suites (`addon-session-hooks.test.ts`, `tests/game-runner.test.js`, `tests/playtime-session-manager.test.js`, `tests/playtime-helper-paths.test.js`, `tests/linux-packaging.test.js`, `tests/macos-packaging.test.js`, `tests/release-artifacts.test.js`) pass on a clean `dist/main/playtime-session-manager` with zero regressions.
- [ ] Execute automated verification command: `node -e "require('node:fs').rmSync('dist/main/playtime-session-manager', { recursive: true, force: true })" && pnpm run ensure:playtime-helper && pnpm run build:main && pnpm run typecheck && pnpm run test:unit && pnpm run verify:deps && cargo test --manifest-path packages/yume-playtime/native/Cargo.toml`.

## Verification Command
```bash
node -e "require('node:fs').rmSync('dist/main/playtime-session-manager', { recursive: true, force: true })" && pnpm run ensure:playtime-helper && pnpm run build:main && pnpm run typecheck && pnpm run test:unit && pnpm run verify:deps && cargo test --manifest-path packages/yume-playtime/native/Cargo.toml
```
