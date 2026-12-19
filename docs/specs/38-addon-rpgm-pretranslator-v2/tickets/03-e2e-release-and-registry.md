# 03 — Subprocess E2E, Cross-Repo `@yumeshelf/addons` Lifecycle Verification, Release `v2.0.0` & `addon-registry` PR

## Epic
PRD: RPG Maker MV/MZ Pre-Translator v2 (Non-Destructive Managed Translations & Directory Swap)

## Status
planned

## Blocked by
- `01.5` — Expanded Safe `data/*.json` Extraction (`MPP_ChoiceEX`, Plugin Text Commands & Pure-Literal `$gameMessage.add`)
- `02` — Migrate to `composite` Manifest (`directorySwap` + `itemsSchema`) & Retire Redundant Backup/Restore/Clear-Cache Actions

## What to Build
> **Scope Guard:** Implement only subprocess E2E tests, cross-repo YumeShelf `@yumeshelf/addons` verification, GitHub Release `v2.0.0` publishing, and `yumeshelf/addon-registry` manifest update; do NOT modify YumeShelf core source files.

Verify the `v2.0.0` single-file bundle end-to-end across MV (`www/data`) and MZ (`data`) fixtures together with YumeShelf's `AddonLifecycleEngine` and `ManagedItemsService`, publish `v2.0.0`, and update `yumeshelf/addon-registry`.

- [ ] 1. **Subprocess CLI E2E Suite (`v2` Sidecar Workflow)**:
  - **Target Area / Seam:** Subprocess CLI E2E test suite in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Exercise bundled `dist/cli.mjs` on MV and MZ temp fixtures (including `MPP_ChoiceEX` `108/408`, allowlisted `357`/`356` text commands, pure-literal `$gameMessage.add`, and unlisted plugin commands that must stay untouched): translate to `en` and `vi` with optional `--source-lang`, verify original `data/`/`www/data/` and `js/plugins.js` stay untouched, verify descriptors and cached resume progress, verify `stderr` redaction and POSIX exit codes.

- [ ] 2. **Cross-Repo `@yumeshelf/addons` Lifecycle & Items Verification Gate**:
  - **Target Area / Seam:** Cross-repo verification script executed against `yumeshelf/YumeShelf` `@yumeshelf/addons` (`parseAddonManifest`, `ManagedItemsService`, `AddonLifecycleEngine`, `ZipExtractor`) (TBD post-`!REC`).
  - Prove full loop: `parseAddonManifest` (`local` & `registry`) -> `ZipExtractor` -> `ManagedItemsService.listItemsForGameAddon` discovers `en` and `vi` -> `AddonLifecycleEngine.prepareLaunch` swaps `en` active in `O(1)` -> `reconcileOnExit` preserves active swap under `Clean on Exit = OFF` -> switching to `vi` swaps cleanly -> `ManagedItemsService.deleteItem` on active `vi` auto-reverts original `data/` and removes `vi`.

- [ ] 3. **Release `v2.0.0` & Update `yumeshelf/addon-registry`**:
  - **Target Area / Seam:** `yumeshelf/addon-rpgm-pretranslator` tag `v2.0.0` release workflow and `yumeshelf/addon-registry` `addons/rpgm-pretranslator.json` PR (TBD post-`!REC`).
  - Tag and release `v2.0.0` with verified deterministic ZIP SHA-256 parity, then open and validate the PR updating `addons/rpgm-pretranslator.json` in `yumeshelf/addon-registry`.

## Acceptance Criteria
- [ ] Subprocess E2E tests pass for MV and MZ sidecar translation flows (`en` + `vi`, optional `--source-lang`, pristine source preservation, and active-swap re-translation).
- [ ] Cross-repo `@yumeshelf/addons` verification proves `parseAddonManifest`, `ZipExtractor`, `ManagedItemsService` scan/active-delete, and `AddonLifecycleEngine` `directorySwap` activate/switch/persist/revert end-to-end.
- [ ] `v2.0.0` release asset SHA-256 passes `yumeshelf/addon-registry` CI (`build-registry.mjs --check` and `verify-hashes.mjs`).

## Verification Command
```bash
# Exact standalone + cross-repo verification commands concretized post-!REC
pnpm run build && pnpm test && pnpm run typecheck
```
