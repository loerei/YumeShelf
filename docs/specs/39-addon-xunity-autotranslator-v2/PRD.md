# PRD: XUnity.AutoTranslator Wrapper v2 (Managed Items & Persistent Shim Integration)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `99c93526fc156c73281ab3130ab85ff9c3e41e44`
- **Upstream Prerequisite:** `docs/specs/37-addon-managed-items-and-persistent-lifecycle`

## Problem Statement
`yumeshelf/addon-xunity-autotranslator` (`v1.0.2`, `strategy: "shim"`) currently deploys 50+ BepInEx / XUnity.AutoTranslator files on every Unity game launch and removes them on exit, while leaving generated translation caches (`BepInEx/Translation/`) and runtime logs invisible to YumeShelf's UI. Once Epic 37 introduces persistent desired-state deployment (`Clean on Exit = OFF` by default) and author-defined `itemsSchema` categories in the **Items** tab, `xunity-autotranslator` needs manifest declarations so users can inspect and delete cached translations, logs, and deployed BepInEx shim files directly from YumeShelf without manually browsing the game folder or launching/exiting the game.

## Solution
Update `yumeshelf/addon-xunity-autotranslator` (`v1.1.0` or `v2.0.0`, `minAppVersion: "3.2.0"`) to adopt Epic 37's Managed Items and persistent shim lifecycle:
1. **Author-Defined `itemsSchema` Declarations:** Declare `BepInEx/Translation` (cached live translations), optional BepInEx logs/cache paths (`BepInEx/LogOutput.log`, `BepInEx/cache`), and `deployed-shims` (`winhttp.dll`, `doorstop_config.ini`, `BepInEx/core/*`, `BepInEx/plugins/*`, `BepInEx/config/*`) in `manifest.json` so all persisted files are transparent and deletable from YumeShelf's **Items** tab.
2. **Persistent Shim Lifecycle Parity (`cleanOnExitDefault: false`):** Explicitly declare `cleanOnExitDefault: false` so BepInEx/XUnity stays deployed across game launches with zero file-copy overhead (preserving `BepInEx/Translation` and letting direct game launches outside YumeShelf remain translated), while still allowing users to revert/clean deployed shim files via the single destructive clean action in **Items** or opt into `Clean on Exit = ON`.
3. **Cross-Repo Verification & Registry Update:** Verify the updated manifest and release archive against YumeShelf's `@yumeshelf/addons` (`parseAddonManifest`, `AddonLifecycleEngine` persistent deploy/config-change/revert, `ManagedItemsService`) and publish the update to `yumeshelf/addon-registry`.

## User Stories
1. As a player using XUnity.AutoTranslator on Unity games, I want BepInEx and XUnity to stay deployed between sessions (zero 50-file copy/delete overhead per launch) while still being able to inspect the disk size of `BepInEx/Translation`, delete cached translations, or remove deployed shim files with one click in the **Items** tab.

## Implementation Decisions
- Preserve all four existing architecture/runtime variants (`mono-x64`, `mono-x86`, `il2cpp-x64`, `il2cpp-x86`), `shimFiles`, `shimTemplates` (`AutoTranslatorConfig.ini.template`), and `configSchema` (`endpoint`, `targetLanguage`, `fromLanguage`).
- Add `minAppVersion: "3.2.0"`, `cleanOnExitDefault: false`, and author-defined `itemsSchema` entries covering cached translations (`path`: `BepInEx/Translation`), runtime logs/caches (if generated), and deployed shim files (`kind: "deployed-shims"`), ensuring all `kind: "path"` entries remain strictly disjoint from `shimFiles`/`shimTemplates` targets (which are owned by `deployed-shims`).
- Omit deprecated `strategy` (adopting Epic 37's strategy-free capability-based manifest with `shimFiles`/`shimTemplates` declaring shim behavior directly, zero breaking changes to BepInEx injection mechanics).

## Upstream Assumptions
- Epic 37 (`37-addon-managed-items-and-persistent-lifecycle`) has landed in `yumeshelf/YumeShelf` (`v3.2.0`) and `yumeshelf/addon-registry`, providing:
  - Strategy-free capability-based manifests supporting `itemsSchema` (`path` and `deployed-shims` kinds) and `cleanOnExitDefault`.
  - Persistent `v2` session journal (`Clean on Exit = OFF` default), `stateHash`-based config-template reconciliation (re-rendering `AutoTranslatorConfig.ini` only when `endpoint`/`targetLanguage`/`fromLanguage` changes), and **Items** tab destructive clean/delete actions.
- Exact `itemsSchema` syntax and target paths MUST be reconciled via `!REC docs/specs/39-addon-xunity-autotranslator-v2` after Epic 37 merges before review or implementation.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing Unity Mono/IL2CPP (`x86`/`x64`) variants, `shimFiles`, `AutoTranslatorConfig.ini.template`, and `configSchema` fields default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Manifest adopts Epic 37's strategy-free capability-based schema (omitting deprecated `strategy`), adding `minAppVersion: "3.2.0"`, `cleanOnExitDefault: false`, and `itemsSchema` categories exposing `BepInEx/Translation`, optional BepInEx logs/cache, and `deployed-shims` in YumeShelf's **Items** tab.

## Testing Decisions
- Verify `parseAddonManifest` (`local` and `registry`), `AddonLifecycleEngine` persistent deploy -> `0ms` second launch -> `AutoTranslatorConfig.ini` config change reconciliation -> `revertAddonDeployment` leaving `BepInEx/Translation` intact while removing deployed shims, and `ManagedItemsService` listing/deleting `BepInEx/Translation` and `deployed-shims` independently.
- Verify `yumeshelf/addon-registry` CI checks (`build-registry.mjs --check` and live `verify-hashes.mjs`).

## Out of Scope
- Upgrading upstream BepInEx or XUnity.AutoTranslator binary payloads unless separately requested.
- Changes to YumeShelf core platform or `addon-registry` validator scripts (owned by Epic 37).

## Tickets
- `01` — Update `xunity-autotranslator` Manifest with `itemsSchema`, `cleanOnExitDefault` & `minAppVersion` (`tickets/01-manifest-items-and-clean-default.md`) — *Blocked by: None (after Epic 37 lands and `!REC` runs)*
- `02` — Cross-Repo `@yumeshelf/addons` Lifecycle & Items Verification, Release & `addon-registry` PR (`tickets/02-verify-release-and-registry.md`) — *Blocked by: `01`*

**Critical Path:** `01 -> 02` *(Run `!REC docs/specs/39-addon-xunity-autotranslator-v2` after Epic 37 merges to concretize file anchors and contracts before deep review or implementation.)*
