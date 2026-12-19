# 02 — Cross-Repo `@yumeshelf/addons` Lifecycle & Items Verification, Release & `addon-registry` PR

## Epic
PRD: XUnity.AutoTranslator Wrapper v2 (Managed Items & Persistent Shim Integration)

## Status
planned

## Blocked by
- `01` — Update `xunity-autotranslator` Manifest with `itemsSchema`, `cleanOnExitDefault` & `minAppVersion`

## What to Build
> **Scope Guard:** Implement only cross-repo verification tests (`xunity-shim-parity.test.ts` or external verification gate), release publication for `yumeshelf/addon-xunity-autotranslator`, and `yumeshelf/addon-registry` manifest update; do NOT modify YumeShelf core runtime behavior.

Prove end-to-end compatibility between the updated `xunity-autotranslator` manifest and YumeShelf's persistent `AddonLifecycleEngine` + `ManagedItemsService`, publish the new release, and update `yumeshelf/addon-registry`.

- [ ] 1. **Cross-Repo Lifecycle & Managed Items Parity Verification**:
  - **Target Area / Seam:** Cross-repo `@yumeshelf/addons` parity test (`xunity-shim-parity` seam in `yumeshelf/YumeShelf` or standalone verification script) (TBD post-`!REC`).
  - Prove: (1) first launch deploys BepInEx/XUnity shims + rendered `AutoTranslatorConfig.ini`; (2) game exit with `Clean on Exit = OFF` retains deployed shims and `BepInEx/Translation/`; (3) second launch with unchanged settings performs zero file copies; (4) changing `targetLanguage` re-reconciles `AutoTranslatorConfig.ini`; (5) `ManagedItemsService` lists both `BepInEx/Translation` and `deployed-shims`; (6) deleting `deployed-shims` reverts BepInEx files cleanly while keeping `BepInEx/Translation` intact; (7) deleting `BepInEx/Translation` clears cached translations independently.

- [ ] 2. **Publish Release & Update `yumeshelf/addon-registry`**:
  - **Target Area / Seam:** `yumeshelf/addon-xunity-autotranslator` release workflow and `yumeshelf/addon-registry` `addons/xunity-autotranslator.json` PR (TBD post-`!REC`).
  - Tag and publish the updated release assets, then open and verify the PR updating `addons/xunity-autotranslator.json` in `yumeshelf/addon-registry` (`build-registry.mjs --check` + live `verify-hashes.mjs`).

## Acceptance Criteria
- [ ] Cross-repo verification proves persistent deploy, `0ms` repeat launch, config-change reconciliation, independent deletion of `BepInEx/Translation` vs `deployed-shims`, and clean revert without data loss.
- [ ] Updated `addons/xunity-autotranslator.json` passes `yumeshelf/addon-registry` CI schema validation and live SHA-256 hash verification.

## Verification Command
```bash
# Exact cross-repo and registry verification commands concretized post-!REC
```
