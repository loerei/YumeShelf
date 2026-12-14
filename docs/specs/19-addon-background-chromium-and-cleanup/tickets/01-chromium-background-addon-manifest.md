# 01 — Stage `background-chromium` Add-on Manifest, Registry Entry & Launch-Args Tests

## Epic
PRD: Chromium/NW.js Background Runner Add-on & Legacy C++ Injector Cleanup (Epic 19)

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Staged `background-chromium` Add-on Artifacts (`strategy: 'launch-args'`)**:
  - **Files:**
    - **[NEW]** [`docs/addons/background-chromium/manifest.json`](file:///d:/Projects/YumeShelf/docs/addons/background-chromium/manifest.json)
    - **[NEW]** [`docs/addons/background-chromium/README.md`](file:///d:/Projects/YumeShelf/docs/addons/background-chromium/README.md)
    - **[NEW]** [`docs/addons/background-chromium/registry-entry.json`](file:///d:/Projects/YumeShelf/docs/addons/background-chromium/registry-entry.json)
  - Author the zero-binary `strategy: 'launch-args'` manifest and matching `registry-entry.json` ready to push to `yumeshelf/addon-background-chromium` and `yumeshelf/addon-registry` after Epic 19.
  - Exact manifest contract:
    ```json
    {
      "manifestVersion": 1,
      "id": "background-chromium",
      "name": "Background Runner (Chromium / NW.js)",
      "version": "1.0.0",
      "author": "YumeShelf",
      "description": "Prevents Chromium and NW.js games (RPG Maker MV/MZ, HTML) from throttling timers or pausing when unfocused.",
      "category": "utility",
      "engineCompatibility": [
        { "tag": "RPGM", "variants": ["mv", "mz"] },
        "HTML"
      ],
      "strategy": "launch-args",
      "launchArgs": [
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows"
      ],
      "readmeUrl": "https://raw.githubusercontent.com/yumeshelf/addon-background-chromium/main/README.md"
    }
    ```
  - `registry-entry.json` contains the exact same `AddonManifest` object so it can be appended verbatim into `registry.json`'s `addons` array.
  - `README.md` documents supported engines (RPG Maker MV, RPG Maker MZ, HTML/NW.js), injected flags, and MultiOS support (Windows, Linux, macOS) with zero native binaries.

- [ ] 2. **Manifest, Compatibility & Lifecycle Integration Tests**:
  - **Files:**
    - **[NEW]** [`packages/yume-addons/tests/background-chromium-manifest.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/background-chromium-manifest.test.ts)
    - **[MODIFY]** [`tests/playtime-session-manager.test.js`](file:///d:/Projects/YumeShelf/tests/playtime-session-manager.test.js)
  - In `background-chromium-manifest.test.ts`:
    - Load `docs/addons/background-chromium/manifest.json` and `docs/addons/background-chromium/registry-entry.json` from disk and verify both pass `parseAddonManifest` with identical normalized output.
    - Verify `matchesEngineCompatibility` returns `true` for `mapStoredEngineToCompatibilityInput('RPG Maker MV')`, `mapStoredEngineToCompatibilityInput('RPG Maker MZ')`, `mapStoredEngineToCompatibilityInput('HTML / WebGL')`, and `mapStoredEngineToCompatibilityInput('HTML')`, and `false` for `'Unity'`, `'RPG Maker VX Ace'`, `'Wolf RPG'`, `'Godot'`, and `null` (`'Unknown'`).
    - Verify `AddonLifecycleEngine.prepareLaunch` (with `InMemoryAddonFileSystem` from `packages/yume-addons/src/fs-adapter.ts` across `'win32'`, `'linux'`, `'darwin'`, using `node:test`) returns the 3 exact `launchArgs` in order with zero `deployedFiles`, zero `companions`, and no `.yumeshelf-session.json` mutation.
  - In `tests/playtime-session-manager.test.js`:
    - Verify that when an `onBeforeLaunch` hook returns `background-chromium`'s 3 `launchArgs`, `PlaytimeSessionManager.launchTrackedGame` merges all 3 flags in order into `SessionJournal.runnerArgs` alongside any base `launchParams.args`.

## Acceptance Criteria
- [ ] `docs/addons/background-chromium/manifest.json` and `registry-entry.json` pass `parseAddonManifest` without errors and match the exact `engineCompatibility` and `launchArgs` contract.
- [ ] `matchesEngineCompatibility` accepts RPG Maker MV/MZ and HTML/WebGL and rejects Unity, RPG Maker VX Ace, Wolf RPG, Godot, and Unknown.
- [ ] `AddonLifecycleEngine.prepareLaunch` merges all 3 flags in order with zero filesystem mutations across `win32`, `linux`, and `darwin`.
- [ ] `PlaytimeSessionManager.launchTrackedGame` propagates `onBeforeLaunch` `launchArgs` into `SessionJournal.runnerArgs`.
- [ ] Execute automated verification command: `pnpm run build:main && pnpm run typecheck && pnpm run test:addons && pnpm run test:node`.

## Verification Command
```bash
pnpm run build:main && pnpm run typecheck && pnpm run test:addons && pnpm run test:node
```
