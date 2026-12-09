# PRD: Chromium/NW.js Background Runner Add-on & Legacy C++ Injector Cleanup (Epic 19)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `d5215e5`
- **Upstream Prerequisite:** `04.1-addon-core-package` + `04.2-addon-host-and-ui`

## Problem Statement

YumeShelf currently contains an unbuilt, broken C++ DLL injector (`native/background-injector/`) invoked by `injectRunInBackgroundDll` in `src/main/playtime-session-manager/injector.ts`. It is not packaged in `extraResources`, breaks inside `.asar`, fails across 32-bit/64-bit mismatches, does not prevent Chromium/NW.js background throttling in RPG Maker MV/MZ or HTML games, and carries severe Windows Defender false-positive risk if bundled into the main installer.

## Solution

1. **Standalone Org Add-on (`yumeshelf/addon-background-chromium`):** Publish a zero-binary `strategy: 'launch-args'` add-on registered in `yumeshelf/addon-registry` that injects Chromium/NW.js unthrottling flags (`--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`) for compatible engines (RPG Maker MV/MZ, NW.js, Electron, HTML) across Windows, Linux, and macOS with zero antivirus risk.
2. **Legacy C++ Decommissioning & Migration:** Remove `native/background-injector/` (`injector.cpp`, `payload.cpp`, `build.js`, committed `payload.dll`), remove `injectRunInBackgroundDll` and the legacy `runInBackground` parameter/UI wiring from YumeShelf core, and migrate existing `game.runInBackground === true` records cleanly to `game.addons`.

## User Stories

1. As a player running RPG Maker MV/MZ, NW.js, or Electron games, I want to enable the Background Runner (Chromium/NW.js) add-on so that games keep running smoothly when unfocused on any OS without antivirus warnings.
2. As a maintainer, I want all dead C++ DLL injector files and broken injection code removed from the YumeShelf repository so that the main installer remains clean.

## Implementation Decisions

- Add-on manifest lives in standalone repository `yumeshelf/addon-background-chromium` and is indexed in `yumeshelf/addon-registry`.
- Core YumeShelf performs 1-to-1 decommissioning of `native/background-injector/`, `injectRunInBackgroundDll`, and legacy `runInBackground` fields/UI toggles after migrating existing persisted flags.

## Upstream Assumptions

- `04.1-addon-core-package` + `04.2-addon-host-and-ui` supports `strategy: 'launch-args'` merging `launchArgs` into `PlaytimeSessionManager` / `ResolvedLaunchParameters`.
- `yumeshelf/addon-registry` is live and reachable by `AddonRegistry`.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Replaces legacy hardcoded `runInBackground` checkbox and C++ DLL injection with Marketplace add-on toggles (`addon-background-chromium` and, optionally, Epic 20 `addon-background-win32`).

## Testing Decisions

- Automated unit tests verifying `launchArgs` propagation into game launch parameters, `runInBackground -> game.addons` migration, and zero remaining references to `native/background-injector`.
- Manual verification by user on real RPG Maker MV/MZ and NW.js games.

## Out of Scope

- Native Win32/Unity/DirectX unfocused window hooking (owned by `20-addon-background-win32-hook`).

## Tickets

- `01` - Author `yumeshelf/addon-background-chromium` Manifest & Registry Entry (`tickets/01-chromium-background-addon-manifest.md`)
- `02` - Migrate `game.runInBackground` & Decommission Legacy C++ Injector (`tickets/02-decommission-legacy-cpp-injector.md`)
