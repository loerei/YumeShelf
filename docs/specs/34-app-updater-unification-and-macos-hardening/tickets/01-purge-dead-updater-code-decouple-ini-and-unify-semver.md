# 01 — Purge Dead Updater Code, Decouple Pure INI Contract, and Unify Semver Comparison

## Epic
PRD: App Updater Unification, Strict Typing, and MultiOS Strategy Hardening

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Delete Dead Differential-Cache Module, Unused `NsisUpdater` Download Listeners & Unused Updater Helpers**:
  - **Files:** **[DELETE]** [src/main/nsis-updater/cache-inputs.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/cache-inputs.ts), **[MODIFY]** [src/main/nsis-updater.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater.ts), **[MODIFY]** [src/main/nsis-updater/updater-events.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/updater-events.ts), **[MODIFY]** [src/main/app-updates/release-utils.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/release-utils.ts), **[MODIFY]** [src/main/app-updates/runtime-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/runtime-strategy.ts)
  - Delete `src/main/nsis-updater/cache-inputs.ts` (`buildGitHubReleaseManifestUrl`, `resolveCurrentReleaseCacheInputs`, `ensureCurrentInstallerCacheState`, `configureDifferentialDownload`) and remove unused `download-progress` / `update-downloaded` `NsisUpdater` listeners from `updater-events.ts` (`nsis-updater/download.ts` downloads directly via `fetch`).
  - Remove dead unreferenced exports from `release-utils.ts` (`firstHexDigest`, `isPortableExeAsset`, `isNsisInstallerAsset`, `isChecksumAsset`, `inferExecutableArtifactKind`) and `runtime-strategy.ts` (`probeWritableDir`, `resolvePortableExecutablePath`).
- [ ] 2. **Decouple Pure `src/shared/installer-contract.ts` From `node:fs/promises` & Unify Prerelease-Safe Semver Comparison**:
  - **Files:** **[MODIFY]** [src/shared/installer-contract.ts](file:///d:/Projects/YumeShelf/src/shared/installer-contract.ts), **[NEW]** [src/main/core/installer-contract-io.ts](file:///d:/Projects/YumeShelf/src/main/core/installer-contract-io.ts), **[MODIFY]** [src/main/install-handoff.ts](file:///d:/Projects/YumeShelf/src/main/install-handoff.ts), **[MODIFY]** [src/installer-shell/main.ts](file:///d:/Projects/YumeShelf/src/installer-shell/main.ts) *(or `src/installer-shell/main.js`)*, **[MODIFY]** [src/main.ts](file:///d:/Projects/YumeShelf/src/main.ts), **[MODIFY]** [src/main/app-updates.ts](file:///d:/Projects/YumeShelf/src/main/app-updates.ts)
  - Keep `src/shared/installer-contract.ts` strictly pure (`escapeIniValue`, `parseInstallerContract`, `serializeInstallerContract`, `0` `node:*` imports, `0` `any`), moving `readInstallerContract` and `writeInstallerContract` (using atomic temp-file + `resilientRename`) into `src/main/core/installer-contract-io.ts` (and updating `build/installer-shell-builder.js` if needed to include `dist/main/core/installer-contract-io.js`).
  - Replace `compareNumericVersions` passed into `createAppUpdateServices` in `src/main.ts` with `compareAppReleaseVersions` (backed by `semver` / `@yumeshelf/addons` `compareSemver`) so `post-update.ts` and `app-updates.ts` evaluate prerelease tags (`3.0.0-beta.1 < 3.0.0`) identically.
- [ ] 3. **Unit Tests for Pure INI Contract & Prerelease Post-Update Comparison**:
  - **Files:** **[NEW]** [src/shared/installer-contract.test.ts](file:///d:/Projects/YumeShelf/src/shared/installer-contract.test.ts), **[MODIFY]** [tests/app-updates.test.js](file:///d:/Projects/YumeShelf/tests/app-updates.test.js), **[MODIFY]** [tests/nsis-updater.test.js](file:///d:/Projects/YumeShelf/tests/nsis-updater.test.js)
  - Verify `parseInstallerContract` / `serializeInstallerContract` round-trips, CRLF/LF normalization, and prerelease version ordering (`2.9.0 < 3.0.0-beta.1 < 3.0.0-beta.2 < 3.0.0`) across both feed checks and `consumePostUpdateMarker`.

## Acceptance Criteria
- [ ] `src/main/nsis-updater/cache-inputs.ts` and the 7 dead helpers in `release-utils.ts` / `runtime-strategy.ts` are deleted.
- [ ] `src/shared/installer-contract.ts` has zero `node:*` imports and zero `any` types, and `createAppUpdateServices` uses a single prerelease-aware version comparator across feed resolution and post-update markers.
- [ ] Execute automated verification command: `npm run compile:main && npm run typecheck && pnpm exec vitest run src/shared/installer-contract.test.ts && node --test tests/app-updates.test.js tests/nsis-updater.test.js`.

## Verification Command
```bash
npm run compile:main && npm run typecheck && pnpm exec vitest run src/shared/installer-contract.test.ts && node --test tests/app-updates.test.js tests/nsis-updater.test.js
```
