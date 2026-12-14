# PRD: Chromium/NW.js Background Runner Add-on & Legacy C++ Injector Cleanup (Epic 19)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `405f146`
- **Upstream Prerequisite:** `04.1-addon-core-package`, `04.2-addon-host-and-ui`, `04.3-addon-task-runner-and-vault`

## Problem Statement

YumeShelf currently contains an unbuilt, broken C++ DLL injector (`native/background-injector/`) invoked by `injectRunInBackgroundDll` in `src/main/playtime-session-manager/injector.ts`. It is not packaged in `extraResources`, breaks inside `.asar`, fails across 32-bit/64-bit mismatches, does not prevent Chromium/NW.js background throttling in RPG Maker MV/MZ or HTML games, and carries severe Windows Defender false-positive risk if bundled into the main installer.

## Solution

1. **Staged Chromium/NW.js Background Runner Add-on (`background-chromium`):** Author a zero-binary `strategy: 'launch-args'` add-on (`manifest.json`, `README.md`, and `registry-entry.json`) staged under `docs/addons/background-chromium/` (ready to push to `yumeshelf/addon-background-chromium` and `yumeshelf/addon-registry` once the `yumeshelf` GitHub organization is created after Epic 19). It injects Chromium/NW.js unthrottling flags (`--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`) for compatible engines (`[{ tag: 'RPGM', variants: ['mv', 'mz'] }, 'HTML']`) across Windows, Linux, and macOS with zero antivirus risk.
2. **Legacy C++ Decommissioning & Schema Migration:** Add a `schemaVersion` 3 -> 4 migration in `src/main/library-state/migrations.ts` that converts persisted `runInBackground === true` on compatible engines (`RPG Maker MV`, `RPG Maker MZ`, `HTML / WebGL`, `HTML`) into `{ addonId: 'background-chromium', enabled: true }` in `game.addons` and strips `runInBackground` from all records. Delete `native/background-injector/`, remove `injectRunInBackgroundDll` (preserving `isPidAlive` and `spawnHelper` in `injector.ts`), and remove the legacy `runInBackground` IPC, preload, state, locale, and `GameCard` UI wiring.

## User Stories

1. As a player running RPG Maker MV/MZ or HTML/NW.js games, I want to enable the Background Runner (Chromium/NW.js) add-on so that games keep running smoothly when unfocused on any OS without antivirus warnings.
2. As an existing user who previously enabled "Run in Background" on compatible RPG Maker MV/MZ or HTML games, I want my preference migrated automatically to `game.addons` without data loss.
3. As a maintainer, I want all dead C++ DLL injector files and broken `runInBackground` wiring removed from the YumeShelf repository so that the main installer and codebase remain clean.

## Implementation Decisions

- **Add-on Contract (`@yumeshelf/addons`):** `background-chromium` uses `manifestVersion: 1`, `id: 'background-chromium'`, `strategy: 'launch-args'`, `category: 'utility'`, and `engineCompatibility: [{ tag: 'RPGM', variants: ['mv', 'mz'] }, 'HTML']`.
- **In-Repo Staging:** Because the `yumeshelf` GitHub org and `yumeshelf/addon-registry` repository will be created after Epic 19, the add-on artifacts are staged in `docs/addons/background-chromium/` and validated directly by automated unit/integration tests against `parseAddonManifest`, `matchesEngineCompatibility`, and `AddonLifecycleEngine.prepareLaunch`.
- **No Core `launchArgs` Deduplication:** `AddonLifecycleEngine` and `PlaytimeSessionManager` continue appending `launchArgs` in declaration order without global token deduplication (avoiding breakage of paired `--flag value` arguments in other add-ons). Tests verify that enabling `background-chromium` once merges all 3 flags cleanly in order.
- **Schema v3 -> v4 Migration:** `CURRENT_SCHEMA_VERSION` increments from `3` to `4` in `src/main/library-state/migrations.ts`, registering `4: migrationM3to4` in `BASELINE_MIGRATIONS`. For every record in `db.games` and `db.archivedGames`:
  - If `record.runInBackground === true` and `matchesEngineCompatibility(mapStoredEngineToCompatibilityInput(record.engine), CHROMIUM_BACKGROUND_COMPATIBILITY)` is `true`, append `{ addonId: 'background-chromium', enabled: true }` to `record.addons` unless an entry with `addonId === 'background-chromium'` already exists.
  - For incompatible or unknown engines (e.g. Unity, Wolf RPG), drop `runInBackground` without adding `background-chromium`.
  - Delete the `runInBackground` property from all records.
  - In `mergeCanonicalGameRecord` and pre-v4 canonicalization merges, preserve `runInBackground: true` ONLY when truthy (never write `runInBackground: false`, delete when falsy) so multi-step v0/v1/v2 -> v4 upgrades carry `true` into `migrationM3to4` while post-v4 `canonicalizeLibraryDatabase` calls never re-introduce `runInBackground` on v4 records.
- **Preserve `injector.ts` Helper Exports:** `src/main/playtime-session-manager/injector.ts` also exports `isPidAlive` and `spawnHelper`, which are actively used by `PlaytimeSessionManager`. Only `InjectDllOptions`, `injectRunInBackgroundDll`, and their now-unused imports are removed.
- **PR Base Branch:** All Epic 19 PRs MUST target `epic/addons-platform` (never `main`).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Removes the legacy `Run in Background` (`action-background-run` / `toggle-bg`) menu item from `GameCard.tsx`, the `toggle-run-in-background` IPC channel, `runInBackground` from `launch-yume` / `StoredGameRecord` / `GameItem`, the `action_background_run` locale key across all 5 locale files, and the broken `native/background-injector/` C++ files. Background execution is now managed via `GameCardAddonsSubmenu` and `AddonsManagerModal` (`background-chromium` add-on, plus Epic 20 `background-win32` later).

## Testing Decisions

- **Add-on Manifest & Lifecycle Seam:** Validate `docs/addons/background-chromium/manifest.json` and `registry-entry.json` directly via `parseAddonManifest`, `matchesEngineCompatibility` (`@yumeshelf/engine`), and `AddonLifecycleEngine.prepareLaunch` (`@yumeshelf/addons`), plus `PlaytimeSessionManager` `onBeforeLaunch` hook propagation into `SessionJournal.runnerArgs`.
- **Migration & Decommissioning Seams:** Unit tests in `src/main/library-state/migrations.test.ts` covering v3 -> v4 migration across compatible engines (RPG Maker MV, RPG Maker MZ, HTML / WebGL), incompatible engines (Unity, RPG Maker VX Ace, Unknown), idempotency when `background-chromium` is already configured, and `archivedGames`. Update existing `library-state`, `playtime-session-manager`, and `renderer` tests to verify zero remaining `runInBackground` / `injectRunInBackgroundDll` / `native/background-injector` references.
- **Manual Verification:** User verifies real RPG Maker MV/MZ or HTML/NW.js game behavior when unfocused after installing the staged add-on.

## Out of Scope

- Creating the `yumeshelf` GitHub Organization, transferring `loerei/YumeShelf`, or publishing `yumeshelf/addon-registry` / `yumeshelf/addon-background-chromium` (deferred to post-Epic-19 org setup).
- Native Win32/Unity/DirectX unfocused window hooking (owned by `20-addon-background-win32-hook`).
- Renaming `src/main/playtime-session-manager/injector.ts` (keep module path stable to minimize diff blast radius).

## Tickets

- `01` — Stage `background-chromium` Add-on Manifest, Registry Entry & Launch-Args Tests (`tickets/01-chromium-background-addon-manifest.md`)
- `02` — Migrate `game.runInBackground` (v3 -> v4) & Decommission Legacy C++ Injector (`tickets/02-decommission-legacy-cpp-injector.md`)
