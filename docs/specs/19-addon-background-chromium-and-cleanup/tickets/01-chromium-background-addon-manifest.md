# 01 - Author `yumeshelf/addon-background-chromium` Manifest & Registry Entry

## Epic
PRD: Chromium/NW.js Background Runner Add-on & Legacy C++ Injector Cleanup (Epic 19)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` + `04.2-addon-host-and-ui` lands and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Standalone Add-on Manifest (`strategy: 'launch-args'`)**:
  - **Target Area / Seam:** Standalone repo `yumeshelf/addon-background-chromium` & `yumeshelf/addon-registry` entry (TBD post-!REC)
  - Declare `launchArgs` (`--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`) scoped to compatible engine tags/variants (RPG Maker MV/MZ, NW.js, Electron, HTML).
- [ ] 2. **Launch-Args Integration Verification**:
  - **Target Area / Seam:** `@yumeshelf/addons` lifecycle + `PlaytimeSessionManager` launch test seam (TBD post-!REC)
  - Verify manifest parses cleanly, matches target engines via `matchesEngineCompatibility`, and merges flags into `ResolvedLaunchParameters` without duplicating flags.

## Acceptance Criteria
- [ ] Manifest passes `parseAddonManifest` validation and injects expected flags on RPG Maker MV/MZ and NW.js game launches across Windows, Linux, and macOS.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/addons test` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons test
```
