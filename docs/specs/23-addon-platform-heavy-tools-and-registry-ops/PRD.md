# PRD: Add-on Platform Heavy-Tool Runtime & Registry Automation (Epic 23)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `0d3dcba`
- **Upstream Prerequisite:** `22-addon-xunity-autotranslator-migration` (post `epic/addons-platform -> main` merge)

## Problem Statement

The initial Add-on Platform release (`04.1`..`22`) handles lightweight declarative add-ons (`launch-args`, `shim`, `companion`, `task`), where each add-on ships as a single ZIP <= 2 GB and upgrades replace the entire `addons/<addonId>/` directory via transactional directory swap.

Two gaps will create friction as the ecosystem grows to heavy multi-gigabyte tools (such as LunaTranslator, local OCR/LLM translation suites, or voice/asset tools) and external community maintainers:
1. **Volatile Upgrade Storage & Heavy-Tool Packaging:** Because `AddonInstaller` swaps all of `addons/<addonId>/` on update, any multi-GB downloaded models, OCR weights, or user caches stored inside the install directory are wiped on add-on updates. In addition, the 2 GB archive cap and zip-only install flow force users to redownload tools they may already have installed externally on disk.
2. **Manual Registry Update Friction:** Keeping `sha256` pinning and PR review in `yumeshelf/addon-registry` is essential to prevent bait-and-switch malware updates, but manually updating manifest JSONs and waiting on manual merges for official org repos adds avoidable operational overhead.

## Solution

1. **Persistent Add-on Data Directory & Heavy-Tool Seams:**
   - Provision a persistent, upgrade-safe per-add-on data directory outside `addons/<addonId>/` (e.g., `addon-data/<addonId>/`) exposed to `companion` and `task` processes via a reserved host environment variable (`YUMESHELF_ADDON_DATA_DIR`), preserved across `AddonInstaller` updates and optionally cleaned up only on explicit uninstall with user choice.
   - Support configurable archive extraction limits for large add-on bundles and/or an opt-in local external executable binding seam so thin companion/task wrappers can launch pre-installed local tools (e.g., an existing `LunaTranslator` directory) without duplicating multi-GB binaries inside AppData.
2. **Registry Maintainer Automation (`yumeshelf/addon-registry`):**
   - Provide a reusable GitHub Actions workflow template for third-party add-on maintainers that automatically computes `sha256` and opens a version-bump PR to `yumeshelf/addon-registry` on tag push, while preserving human PR review as the security boundary.
   - Configure automated verification and trusted auto-merge rules in `yumeshelf/addon-registry` for release PRs originating from official `yumeshelf/*` add-on repositories.

## User Stories

1. As a user running a heavy companion add-on (such as LunaTranslator with local OCR models), I want add-on updates to preserve my downloaded models/settings and optionally reuse my existing local installation without duplicating gigabytes of data.
2. As an add-on maintainer, I want tagging a new release in my repository to open a verified `addon-registry` PR automatically without hand-editing hashes or JSON files.

## Implementation Decisions

- Preserve `sha256` pinning and PR gating in `yumeshelf/addon-registry` as a strict supply-chain security invariant; do NOT allow unpinned dynamic remote release URLs in the Marketplace.
- Separate immutable add-on binaries (`addons/<addonId>/`) from mutable persistent data (`addon-data/<addonId>/`) rather than attempting partial merges inside `transactionalDirectorySwap`.
- Keep all heavy-tool capabilities opt-in via manifest schema extensions without breaking existing `manifestVersion: 1` add-ons.

## Upstream Assumptions

- `04.1`..`22` (`epic/addons-platform`) has merged into `main`, providing `AddonInstaller`, `AddonHostService`, `CompanionSupervisor`, `TaskRunnerService`, and `yumeshelf/addon-registry`'s `addons/*.json` CI auto-build pipeline.
- Companion launch environment injection reserves `YUMESHELF_*` host keys (`YUMESHELF_GAME_EXE`, `YUMESHELF_GAME_DIR`, `YUMESHELF_GAME_KEY`, `YUMESHELF_HOST_PID`) and strips case-insensitive collisions before spawning.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Adds persistent `YUMESHELF_ADDON_DATA_DIR` directory provisioning for add-on processes, optional heavy-tool archive/external-binary configuration seams, and automated PR/auto-merge workflows in `yumeshelf/addon-registry`.

## Testing Decisions

- In-memory filesystem and lifecycle tests in `@yumeshelf/addons` and `AddonHostService` verifying `addon-data/<addonId>/` survives `AddonInstaller` upgrades, respects strict path containment, and injects `YUMESHELF_ADDON_DATA_DIR` with collision stripping.
- Verification of external executable path validation (containment/existence checks, no raw `.bat`/`.cmd` execution) and CI workflow validation in `yumeshelf/addon-registry`.

## Out of Scope

- Removing `sha256` verification or allowing unreviewed runtime binary downloads from third-party URLs.
- Building a specific `yumeshelf/addon-lunatranslator` repository (separate add-on repo once these platform seams land).

## Tickets

- `01` — Persistent Add-on Data Directory & Heavy-Tool Runtime Seams (`tickets/01-persistent-addon-data-and-heavy-tools.md`)
- `02` — Add-on Registry Maintainer Automation & Trusted Auto-Merge (`tickets/02-registry-maintainer-automation.md`)
