# PRD: RPG Maker MV/MZ Pre-Translator v2 (Non-Destructive Managed Translations & Directory Swap)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `99c93526fc156c73281ab3130ab85ff9c3e41e44`
- **Upstream Prerequisite:** `docs/specs/37-addon-managed-items-and-persistent-lifecycle`

## Problem Statement
`yumeshelf/addon-rpgm-pretranslator` `v1.0.0` performs in-place mutation of RPG Maker MV/MZ `data/*.json` (or `www/data/*.json`) files, requiring its own immutable backup snapshot store (`backup-store`) and manual `restore` and `clear-cache` task actions. Players cannot keep multiple translated languages side by side (e.g., `en` and `vi`), toggle between original and translated gameplay via YumeShelf's enable switch, pick an optional source language alongside the target language, or manage/delete generated language packs and caches from YumeShelf's unified **Items** tab.

## Solution
Upgrade `yumeshelf/addon-rpgm-pretranslator` to `v2.0.0` (`minAppVersion: "3.2.0"`) on top of Epic 37's capability-based manifest contract, `O(1)` `directorySwap`, persistent desired-state lifecycle, `Actions` tab, and Managed Items tab:
1. **Non-Destructive Sidecar Output:** `translate` reads pristine source files directly from `data/` (or `www/data/`, guaranteed pristine by Epic 37's host pre-task active-swap auto-revert invariant) and writes translated JSON files into a sidecar language directory alongside `data/` (e.g., `data.yumeshelf-<lang>/` or `www/data.yumeshelf-<lang>/`) with a standard item descriptor file (label, target language, source language, model/provider metadata, and `swapTarget`), never mutating the pristine original game directory during translation.
2. **Optional `--source-lang` Support:** Allow players to optionally specify `--source-lang` (defaulting to auto-detect / Japanese) alongside `--target-lang` across CLI parsing, cache key isolation, and all three translation providers (OpenAI-compatible, Google GTX, DeepL).
3. **Host-Managed Activation, Selection, Pinned Navigation & Cleanup:** Migrate `manifest.json` from legacy `strategy: "task"` to Epic 37's strategy-free capability-based manifest declaring `directorySwap`, `itemsSchema` (author-defined categories for `Translations` with dynamic `selectableAs` binding and `Translation Cache`), `actions: [translate]`, and `pinnedActions: ["actions_tab"]` (retiring redundant `restore` and `clear-cache` CLI actions and the add-on's duplicate backup store, since YumeShelf's host lifecycle and **Items** tab own activation, revert, and deletion).
4. **Expanded Safe `data/*.json` Extraction:** Extend the MV/MZ extractor and symmetric patcher strictly within `data/` (`www/data/`) to cover high-frequency player-facing UI text missed in v1: `MPP_ChoiceEX` choice help blocks (`code 108` sentinel preserved + contiguous `code 408` lines translated, reading `MPP_ChoiceEX["Choice Help Commands"]` read-only from `js/plugins.js` when present), curated display-text plugin command allowlists (`code 357` MZ `DTextPicture::dText`, `TextPicture::set`, `DarkPlasma_CharacterText::register`; `code 356` MV `D_TEXT`, `CommonPopup add text:...`, `インフォ表示`), and pure single-string-literal `$gameMessage.add("...")` calls in `code 355`/`655`.

## User Stories
1. As a player with an RPG Maker MV/MZ game, I want to translate the game into multiple languages (optionally picking source language and target language) without mutating the original files, then toggle the add-on ON and pick my active language from a dynamic dropdown in Add-on Settings.
2. As a player who wants to play in the original language or free up disk space, I want toggling OFF (or using the destructive clean/delete buttons in the **Items** tab) to revert to original game files cleanly in `O(1)` time without re-copying JSON files.

## Implementation Decisions
- Adopt Epic 37's strategy-free capability-based `manifest.json` (omitting deprecated `strategy`) with `minAppVersion: "3.2.0"`, single `runtime: "node"` bundle (`dist/cli.mjs`), `directorySwap` targeting `["data", "www/data"]`, `itemsSchema` categories for generated translations (`directory-pattern`, `selectableAs` bound to active translation setting) and per-game translation cache (`path` using `{{gameHash}}`), `actions: [translate]`, and `pinnedActions: ["actions_tab"]` (so pinning shows the enable/disable toggle plus a direct shortcut to the **Actions** tab).
- Preserve all v1 RPGM extraction, 2-layer token shielding, word-wrapping, lossless JSON patching (BOM/CRLF/indentation), SSRF/redaction guards, retry/bisecting pipeline, and resume-safe cache invariants.
- Rely on Epic 37's host pre-task active-swap auto-revert invariant so `data/`/`www/data/` is always restored to the pristine original directory before `translate` runs (zero coupling to YumeShelf's internal `.yumeshelf-orig` backup suffix inside this repository).
- Remove manual `restore` and `clear-cache` task actions and redundant backup-store plumbing once YumeShelf host's `directorySwap` + **Items** tab covers revert and deletion (documenting v1 -> v2 upgrade notes for existing v1 users with legacy backups).

## Upstream Assumptions
- Epic 37 (`37-addon-managed-items-and-persistent-lifecycle`) has landed in `yumeshelf/YumeShelf` (`v3.2.0`) and `yumeshelf/addon-registry`, providing:
  - Strategy-free capability-based manifests supporting `actions` (`runtime: "node"`), `pinnedActions` (`["actions_tab"]`), `directorySwap`, `itemsSchema` (`directory-pattern` with descriptor file + `selectableAs`, and `path` with `{{gameHash}}`), and `cleanOnExitDefault`.
  - Host-managed `O(1)` `directorySwap` activation, rollback, persistent `Clean on Exit = OFF` default lifecycle, prioritized **Actions** tab, and **Items** tab deletion with active-item auto-revert.
  - Dynamic dropdown population in `AddonSettingsForm` for `selectableAs`-bound `configSchema` `select` fields.
- Exact field names, descriptor file schema, and backup suffix conventions MUST be reconciled via `!REC docs/specs/38-addon-rpgm-pretranslator-v2` against the final merged Epic 37 contracts before review or implementation.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing RPGM MV/MZ extraction whitelists, token shielding, placeholder/injection verification, provider adapters, SSRF/redaction guards, and deterministic ZIP32 packaging default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: `translate` switches from in-place mutation of `data/*.json` to writing a non-destructive sidecar language directory (`data.yumeshelf-<lang>/` or `www/data.yumeshelf-<lang>/`) with an item descriptor file.
- **`INTENTIONALLY_CHANGED`**: `manifest.json` migrates from legacy `strategy: "task"` (actions `translate`, `restore`, `clear-cache`) to a strategy-free capability-based manifest (`actions: [translate]`, `pinnedActions: ["actions_tab"]`, `directorySwap`, `itemsSchema`, `minAppVersion: "3.2.0"`), delegating revert and cache/item deletion to YumeShelf's host lifecycle and **Items** tab.
- **`INTENTIONALLY_CHANGED`**: CLI and provider adapters accept an optional `--source-lang` input alongside `--target-lang`, factored into cache key isolation.
- **`INTENTIONALLY_CHANGED`**: `data/*.json` extraction and patching expand via strict allowlists to include `MPP_ChoiceEX` `code 108`+`408` choice help lines (keeping `108` untouched), allowlisted display-text plugin commands (`code 357`/`356`), and pure single-literal `$gameMessage.add(...)` (`code 355`/`655`), while keeping unlisted plugin commands, `code 122`, `note` tags, and asset identifiers untouched.

## Testing Decisions
- Verify sidecar translation generation (pristine original `data/` byte-unchanged), descriptor file schema conformance, optional `--source-lang` forwarding across all 3 providers, and pristine-source resolution when an active host swap is already present.
- Verify cross-repo integration against YumeShelf's `@yumeshelf/addons` (`parseAddonManifest`, `ManagedItemsService`, `AddonLifecycleEngine` `directorySwap` activate/switch/revert, and `ZipExtractor`) and `yumeshelf/addon-registry` CI validation.

## Out of Scope
- Changes to YumeShelf core platform or `addon-registry` validator scripts (owned by Epic 37).
- RPG Maker VX Ace / RGSS binary archive translation or runtime JS hooking.
- Translating or mutating `js/plugins.js` (deferred to future backlog per the temporary data-only boundary in `addon-rpgm-pretranslator/AGENTS.md`; read-only inspection of `js/plugins.js` for plugin config such as `MPP_ChoiceEX` triggers is permitted).
- Translating text baked into image/media assets (`.png`, `img/`, etc.) or non-translatable internal identifiers (`Live2DInterfaceMZ`, `code 122`, `note` logic tags, audio/picture filenames).

## Tickets
- `01` — Non-Destructive Sidecar Translation Output, Item Descriptor & Optional `--source-lang` (`tickets/01-sidecar-output-and-source-lang.md`) — *Blocked by: None (after Epic 37 lands and `!REC` runs)*
- `01.5` — Expanded Safe `data/*.json` Extraction (`MPP_ChoiceEX`, Plugin Text Commands & Pure-Literal `$gameMessage.add`) (`tickets/01.5-expanded-data-extraction.md`) — *Blocked by: None (can run in parallel with `01` after Epic 37 lands and `!REC` runs)*
- `02` — Migrate to `composite` Manifest (`directorySwap` + `itemsSchema`) & Retire Redundant Backup/Restore/Clear-Cache Actions (`tickets/02-composite-manifest-and-cleanup.md`) — *Blocked by: `01`*
- `03` — Subprocess E2E, Cross-Repo `@yumeshelf/addons` Lifecycle Verification, Release `v2.0.0` & `addon-registry` PR (`tickets/03-e2e-release-and-registry.md`) — *Blocked by: `01.5`, `02`*

**Critical Path:** `01 -> 02 -> 03` *(with `01.5` parallelizable alongside `01 -> 02`; run `!REC docs/specs/38-addon-rpgm-pretranslator-v2` after Epic 37 merges to concretize file anchors and contracts before deep review or implementation.)*
