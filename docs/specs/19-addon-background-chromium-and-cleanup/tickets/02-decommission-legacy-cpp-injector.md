# 02 - Migrate `game.runInBackground` & Decommission Legacy C++ Injector

## Epic
PRD: Chromium/NW.js Background Runner Add-on & Legacy C++ Injector Cleanup (Epic 19)

## Status
planned

## Blocked by
- `01` - Author `yumeshelf/addon-background-chromium` Manifest & Registry Entry

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Migrate `game.runInBackground` to `game.addons`**:
  - **Target Area / Seam:** `src/main/library-state/` migrations, loader, continuity & actions (TBD post-!REC)
  - Convert persisted `runInBackground === true` on compatible engines into `game.addons` entry and remove the legacy `runInBackground` property cleanly.
- [ ] 2. **Delete Legacy C++ Injector & Wiring**:
  - **Target Area / Seam:** `native/background-injector/`, `src/main/playtime-session-manager/injector.ts`, `GameCard` / IPC legacy `runInBackground` toggle (TBD post-!REC)
  - Remove `native/background-injector/` directory completely, remove `injectRunInBackgroundDll`, and remove legacy `runInBackground` IPC/UI toggle in favor of `GameCardAddonsSubmenu`.

## Acceptance Criteria
- [ ] Zero references to `native/background-injector` or `injectRunInBackgroundDll` remain in tracked source or tests.
- [ ] Existing `games.json` records with `runInBackground: true` migrate cleanly without data loss.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node
```
