# 01 — Purge Dead Modules, Stale `preload.js`, and Zombie Telemetry Subsystem

## Epic
PRD: Legacy JS Elimination, Dead Code Purge, and Electron Host Core Hygiene

## Status
completed

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Delete Stale `src/preload.js`, Dead Core/Icon Wrappers, and Broken `build:ts` Script**:
  - **Files:** **[DELETE]** [src/preload.js](file:///d:/Projects/YumeShelf/src/preload.js), **[DELETE]** [src/main/core/filesystem-adapter.ts](file:///d:/Projects/YumeShelf/src/main/core/filesystem-adapter.ts), **[DELETE]** [src/main/core/zip-extractor.ts](file:///d:/Projects/YumeShelf/src/main/core/zip-extractor.ts), **[DELETE]** [src/main/core/version-utils.ts](file:///d:/Projects/YumeShelf/src/main/core/version-utils.ts), **[DELETE]** [src/main/icon-pipeline/pe-resource-decoder.ts](file:///d:/Projects/YumeShelf/src/main/icon-pipeline/pe-resource-decoder.ts), **[DELETE]** [src/main/icon-pipeline/desktop-entry.ts](file:///d:/Projects/YumeShelf/src/main/icon-pipeline/desktop-entry.ts), **[MODIFY]** [src/main/icon-pipeline/cropper.ts](file:///d:/Projects/YumeShelf/src/main/icon-pipeline/cropper.ts), **[MODIFY]** [src/main/startup.ts](file:///d:/Projects/YumeShelf/src/main/startup.ts), **[MODIFY]** [src/main.ts](file:///d:/Projects/YumeShelf/src/main.ts), **[MODIFY]** [src/main/language-packs/service.ts](file:///d:/Projects/YumeShelf/src/main/language-packs/service.ts), **[MODIFY]** [package.json](file:///d:/Projects/YumeShelf/package.json)
  - Delete `src/preload.js` and remove `"build:ts": "tsup src/main.js --out-dir dist --format cjs"` from `package.json`.
  - Delete `src/main/core/version-utils.ts` and update `src/main.ts` and `src/main/language-packs/service.ts` to import `compareNumericVersions` / `VersionValue` directly from `../../shared/version-utils` (`./shared/version-utils` in `src/main.ts`).
  - Delete dead `src/main/core/filesystem-adapter.ts`, `src/main/core/zip-extractor.ts`, `src/main/icon-pipeline/pe-resource-decoder.ts`, and `src/main/icon-pipeline/desktop-entry.ts`.
  - Remove unreferenced `CropResult` and `cropTransparentPaddingFromDataUrl` from `src/main/icon-pipeline/cropper.ts` and unreferenced `TimedTaskResult` / `createTimedTask` / unused `isNetworkLikeError` option from `src/main/startup.ts` (and `src/main.ts`).
- [x] 2. **Complete Decommissioning of Zombie `src/main/telemetry/` Subsystem**:
  - **Files:** **[DELETE]** [src/main/telemetry/shipper.ts](file:///d:/Projects/YumeShelf/src/main/telemetry/shipper.ts), **[DELETE]** [src/main/telemetry/sanitizer.ts](file:///d:/Projects/YumeShelf/src/main/telemetry/sanitizer.ts), **[MODIFY]** [src/main/ipc/controllers/library.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/library.controller.ts), **[MODIFY]** [src/main/save-editor/formats/pure-json.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/pure-json.ts), **[MODIFY]** [src/main/save-editor/formats/rpg-maker-mv.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/rpg-maker-mv.ts)
  - Delete `src/main/telemetry/shipper.ts` and `src/main/telemetry/sanitizer.ts`.
  - Remove `TelemetryShipper` imports and `.setTelemetryEnabled(...)` / `.track(...)` calls from `library.controller.ts`, `pure-json.ts`, and `rpg-maker-mv.ts`, preserving error throwing and `updateLibraryConfig` execution intact.
- [x] 3. **Port Live `service.ts` Regression Tests, Remove Orphaned Legacy Tests, and Update Direct `@yumeshelf/engine` Test Imports**:
  - **Files:** **[MODIFY]** [tests/icon-pipeline-local-image.test.js](file:///d:/Projects/YumeShelf/tests/icon-pipeline-local-image.test.js), **[DELETE]** [tests/filesystem-adapter.test.js](file:///d:/Projects/YumeShelf/tests/filesystem-adapter.test.js), **[DELETE]** [tests/zip-extractor.test.js](file:///d:/Projects/YumeShelf/tests/zip-extractor.test.js), **[DELETE]** [tests/pe-resource-decoder.test.js](file:///d:/Projects/YumeShelf/tests/pe-resource-decoder.test.js), **[MODIFY]** [src/main/ipc/controllers/library.controller.test.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/library.controller.test.ts), **[MODIFY]** [tests/icon-pipeline-optimization.test.js](file:///d:/Projects/YumeShelf/tests/icon-pipeline-optimization.test.js), **[MODIFY]** [tests/app-updates-background.test.js](file:///d:/Projects/YumeShelf/tests/app-updates-background.test.js)
  - Before deleting `tests/pe-resource-decoder.test.js`, port its live `service.ts` test block (`tests/pe-resource-decoder.test.js:373-406`, `Local Game Image & MIME Type Utilities`) into `tests/icon-pipeline-local-image.test.js`:
    - Import `getImageMimeType` alongside `findLocalGameImage` from `../dist/main/icon-pipeline/service`.
    - Carry forward the `getImageMimeType` assertions (`png` -> `image/png`, `jpg` -> `image/jpeg`, `jpeg` -> `image/jpeg`, `svg` -> `image/svg+xml`, `ico` -> `image/x-icon`, `webp` -> `image/webp`).
    - Carry forward the `findLocalGameImage` Linux `.desktop` fallback test (`play.desktop` referencing `Icon=art.jpg` alongside `game.sh` with no root icon image -> returns `{ imgPath: iconPath, ext: 'jpg' }`, with `finally` temp-dir cleanup).
  - Delete orphaned tests exercising deleted dead modules (`tests/filesystem-adapter.test.js`, `tests/zip-extractor.test.js`, `tests/pe-resource-decoder.test.js`).
  - Update `library.controller.test.ts` to remove `TelemetryShipper` spies, retain/adapt the existing `libraryState.updateLibraryConfig` rejection-propagation test from `L94-103` (removing only the `TelemetryShipper` spy and asserting that when `libraryState.updateLibraryConfig` rejects, e.g., `new Error('Unauthorized libraryPath in permutation')`, the `update-library-config` IPC handler propagates that rejection to the caller), and add a focused regression assertion verifying `update-library-config` with `{ telemetryEnabled: true }` / `{ telemetryEnabled: false }` still delegates cleanly to `libraryState.updateLibraryConfig` and returns the updated config without throwing; update `tests/icon-pipeline-optimization.test.js:42-45` to import `PeResourceDecoder` and `extractPeIcon` directly from `@yumeshelf/engine` instead of `../dist/main/icon-pipeline/pe-resource-decoder`; and remove unused `isNetworkLikeError: () => false` props passed to `createStartupServices` in `tests/app-updates-background.test.js:260,567,599,634`.
- [x] 4. **Clean-`dist` Build & Full Unit Verification**:
  - Wipe `dist/` prior to rebuilding preload, main, and assets so zero stale compiled `.js` artifacts (`dist/main/icon-pipeline/pe-resource-decoder.js`, `dist/main/telemetry/shipper.js`, `dist/main/core/version-utils.js`) can mask missing imports during `npm run test:unit`.

## Acceptance Criteria
- [x] `src/preload.js`, `src/main/core/{filesystem-adapter,zip-extractor,version-utils}.ts`, `src/main/icon-pipeline/{pe-resource-decoder,desktop-entry}.ts`, and `src/main/telemetry/{shipper,sanitizer}.ts` no longer exist on disk, and `package.json` contains no `build:ts` script referencing `src/main.js`.
- [x] Zero references to `TelemetryShipper`, `CropResult`, `cropTransparentPaddingFromDataUrl`, `createTimedTask`, or `../dist/main/icon-pipeline/pe-resource-decoder` remain anywhere in `src/` or `tests/`.
- [x] `tests/icon-pipeline-local-image.test.js` retains both `getImageMimeType` (`png`/`jpg`/`jpeg`/`svg`/`ico`/`webp`) and `.desktop`-fallback `findLocalGameImage` assertions after `tests/pe-resource-decoder.test.js` is deleted, and `src/main/ipc/controllers/library.controller.test.ts` retains `libraryState.updateLibraryConfig` rejection-propagation coverage (`L94-103` adapted without `TelemetryShipper`) and verifies `update-library-config` with `{ telemetryEnabled: true | false }` delegates cleanly to `libraryState.updateLibraryConfig`.
- [x] Execute clean-`dist` automated verification command: `node -e "require('node:fs').rmSync('dist', { recursive: true, force: true })" && npm run build:preload && npm run build:main && npm run copy:assets && npm run typecheck && npm run test:unit`.

## Verification Command
```bash
node -e "require('node:fs').rmSync('dist', { recursive: true, force: true })" && npm run build:preload && npm run build:main && npm run copy:assets && npm run typecheck && npm run test:unit
```
