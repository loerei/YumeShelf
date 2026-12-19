# 02 — Migrate to Capability-Based Manifest (`directorySwap` + `itemsSchema` + `pinnedActions`) & Retire Redundant Backup/Restore/Clear-Cache Actions

## Epic
PRD: RPG Maker MV/MZ Pre-Translator v2 (Non-Destructive Managed Translations & Directory Swap)

## Status
planned

## Blocked by
- `01` — Non-Destructive Sidecar Translation Output, Item Descriptor & Optional `--source-lang`

## What to Build
> **Scope Guard:** Implement only the manifest migration to Epic 37's strategy-free capability-based contract (`pinnedActions: ["actions_tab"]`, `directorySwap`, `itemsSchema`), retirement of redundant v1 in-place backup/restore/clear-cache CLI commands, and documentation updates in `yumeshelf/addon-rpgm-pretranslator`; preserve deterministic ZIP32 packaging and `translate` CLI safety invariants.

Migrate `addon-rpgm-pretranslator` to Epic 37's capability-based manifest contract so YumeShelf's host manages language activation/revert (`directorySwap`), pinned **Actions** tab navigation (`pinnedActions: ["actions_tab"]`), and item/cache cleanup (**Items** tab), removing redundant v1 backup/restore/clear-cache boilerplate.

- [ ] 1. **Retire Redundant In-Place Backup/Restore/Clear-Cache Plumbing**:
  - **Target Area / Seam:** Storage backup store, CLI subcommand dispatch, action orchestrators, and legacy unit tests in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Remove the v1 in-place `backup-store`, `restore` subcommand, and `clear-cache` subcommand once host-managed `directorySwap` and **Items** tab deletion replace them, preserving the resume-safe `TranslationCache` and atomic file writer.

- [ ] 2. **Upgrade `manifest.json`, Staged Registry Entry & Documentation**:
  - **Target Area / Seam:** Add-on `manifest.json`, `registry/rpgm-pretranslator.json`, `package.json` (`2.0.0`), `README.md`, and manifest contract tests in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Update `manifest.json` to `version: "2.0.0"`, `minAppVersion: "3.2.0"`, **omitting deprecated `strategy`**, with `cleanOnExitDefault: false`, `configSchema` (dynamic `activeTranslation` select field), `itemsSchema` (author-defined `Translations` category bound via `selectableAs: "activeTranslation"` matching `data.yumeshelf-*` / `www/data.yumeshelf-*` + `Translation Cache` category targeting `cache/{{gameHash}}`), `directorySwap` (`targetCandidates: ["data", "www/data"]`), `actions: [translate]` (with optional `sourceLang` input + `mutatesGameFiles: false` or per Epic 37 concurrency guard), and `pinnedActions: ["actions_tab"]`.
  - Document v1 -> v2 upgrade guidance in `README.md` (including how v1 users with an existing in-place translation can restore before upgrading or clear legacy `backups/`).

- [ ] 3. **Manifest & Contract Tests**:
  - **Target Area / Seam:** Manifest contract test suite in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Verify `manifest.json` and `registry/rpgm-pretranslator.json` omit deprecated `strategy`, conform to Epic 37's capability-based schema (`directorySwap` + `itemsSchema` + `actions` + `pinnedActions: ["actions_tab"]`), maintain `argsTemplate` <-> `parseCliArgs` parity (including optional `--source-lang`), and preserve deterministic ZIP32 build parity.

## Acceptance Criteria
- [ ] `manifest.json` omits deprecated `strategy` and declares `minAppVersion: "3.2.0"`, `directorySwap`, `itemsSchema` (`Translations` with `selectableAs` and `Translation Cache`), `actions: [translate]` with optional `sourceLang`, and `pinnedActions: ["actions_tab"]`.
- [ ] Redundant v1 `backup-store`, `restore`, and `clear-cache` CLI paths are cleanly removed with zero dead exports or orphaned tests.
- [ ] Execute standalone build, test, and typecheck suite with 100% pass rate (concretized post-`!REC`).

## Verification Command
```bash
# Exact standalone verification command concretized post-!REC
pnpm run build && pnpm test && pnpm run typecheck
```
