# PRD: Add-on Platform Heavy-Tool Runtime & Registry Automation (Epic 23)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `c27c1dc`
- **Upstream Prerequisite:** `22-addon-xunity-autotranslator-migration` (merged into `epic/addons-platform` at `276c0ef`)
- **PR Base Branch:** `epic/addons-platform`

## Problem Statement

The Add-on Platform (`04.1`..`22`) handles lightweight declarative add-ons (`launch-args`, `shim`, `companion`, `composite`, `task`), where each add-on ships as a standard 32-bit ZIP <= 2 GiB and upgrades replace the entire `addons/<addonId>/` directory via `transactionalDirectorySwap`.

Three concrete limitations block heavy multi-gigabyte tools (such as LunaTranslator, local OCR/LLM suites, or voice/asset toolchains) and low-friction community registry operations:
1. **Volatile Upgrade Storage:** `AddonInstaller` and `LocalArchiveImporter` swap `addons/<addonId>/` atomically on every update. Any downloaded models, OCR weights, or runtime caches stored inside the install directory are wiped on upgrade, and `TaskRunnerService` does not expose a persistent per-add-on data directory at all.
2. **Archive Size Cap & Binary Duplication:** `ZipExtractor` parses only 32-bit ZIP headers (`readUInt32LE`, 4 GiB ceiling, 65,535 entries max), defaults to `DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 GiB`, and performs no disk-space pre-check (`statfs`) before extracting. Separately, `CompanionSupervisor` and `TaskRunnerService` strictly require `entryPoint` inside `addons/<addonId>/`, preventing thin add-ons from reusing pre-installed local tools (e.g., an existing `LunaTranslator` directory) without duplicating gigabytes of binaries inside AppData.
3. **Manual Registry Operations & Unverified PR Hashes:** `yumeshelf/addon-registry` (`scripts/build-registry.mjs`) validates manifest JSON syntax and `sha256` hex shape on PRs, but does not verify live `downloadUrl` archives against declared `sha256` hashes, provides no reusable GitHub Actions workflow for maintainers to open version-bump PRs on tag push, and requires manual merge for official `yumeshelf/*` releases.

## Solution

1. **Persistent Per-Add-on Data Directory (`01.1`):**
   - Provision a strictly contained sibling directory `addon-data/<addonId>/` alongside `addons/` (`path.join(app.getPath('userData'), 'addon-data')`), preserved across all `AddonInstaller` and `LocalArchiveImporter` upgrades.
   - Inject `YUMESHELF_ADDON_DATA_DIR` into both companion processes (`RESERVED_COMPANION_HOST_ENV_KEYS` with case-insensitive collision stripping) and task processes (plus `{{addonDataDir}}` in `TaskInterpolationBuiltIns`), and block `YUMESHELF_ADDON_DATA_DIR` / `YUMESHELF_EXTERNAL_EXE` in `isBlockedCredentialEnvVar`.
   - Extend uninstall (`AddonInstaller.uninstall`, `AddonHostService.uninstall`, IPC, and `AddonsManagerModal`) with an opt-in `removeData` choice (default `false`; checkbox shown only when persistent data exists).
2. **ZIP64 Extraction, Configurable Caps & Disk-Space Pre-Check (`01.2`):**
   - Add full ZIP64 support (ZIP64 EOCD Locator `0x07064b50`, ZIP64 EOCD `0x06064b50`, ZIP64 Extra Field `0x0001` for 64-bit `uncompressedSize`, `compressedSize`, `localHeaderOffset`, and `entryCount`) to `ZipExtractor` with `Number.MAX_SAFE_INTEGER` overflow guards and existing anti-zip-bomb invariants.
   - Add optional `statfs` (`getAvailableBytes(dirPath)`) to `IAddonFileSystem` / `NodeAddonFileSystem` / `InMemoryAddonFileSystem` and fail fast with `DISK_SPACE_INSUFFICIENT` before extraction when available space cannot cover uncompressed size plus safety headroom.
   - Support configurable `maxUncompressedBytes` / `maxDownloadBytes` caps (keeping 2 GiB safe default for remote registry downloads while allowing higher opt-in limits for local ZIP64 archive imports).
3. **Opt-in External Local Executable Binding (`01.3.1` & `01.3.2`):**
   - Extend `AddonManifestBase` with optional `externalExecutable?: ExternalExecutableSpec` (`label`, `description?`, `allowedFileNames?`, `required?`) and allow `companion` / `task` variants to omit `entryPoint` when `externalExecutable` is declared.
   - Persist user-selected `externalExecutablePath?: string` on `InstalledAddonRecord` (preserved across upgrades, cleared on uninstall), selected strictly via native OS file dialog in Electron main process (`addons:pick-external-executable` / `addons:clear-external-executable`), never arbitrary unvalidated shell strings from renderer.
   - Support both execution modes in `CompanionSupervisor`, `TaskRunnerService`, and `AddonHostService`:
     - **Direct launch** when variant `entryPoint` is omitted: validate `realpath` + regular file (`stat.isFile()`), block `.bat`/`.cmd`, enforce optional `allowedFileNames` case-insensitive basename match, spawn with `shell: false`, `cwd = dirname(externalExeReal)`.
     - **Wrapper env injection** when variant `entryPoint` is present: inject `YUMESHELF_EXTERNAL_EXE` into companion/task env (collision-stripped) and `{{externalExe}}` into `TaskInterpolationBuiltIns`.
   - Render an External Executable binding section in `AddonDetailView` when `manifest.externalExecutable` is declared.
4. **Registry Maintainer Automation & Trusted Auto-Merge (`02`):**
   - Add `scripts/verify-hashes.mjs` and integrate it into `yumeshelf/addon-registry/.github/workflows/registry.yml` so PRs verify live `downloadUrl` -> `sha256` on changed `addons/*.json` manifests with HTTPS-only, size, and timeout bounds.
   - Publish `.github/workflows/reusable-submit-addon.yml` (`workflow_call`) and document it in `DEVELOPER_GUIDE.md` so third-party and official maintainers auto-open verified registry PRs on tag push.
   - Add `.github/workflows/trusted-automerge.yml` and `CODEOWNERS` so PRs touching exclusively official `yumeshelf/*` add-on entries whose `downloadUrl` targets `https://github.com/yumeshelf/...` auto-merge after CI passes, while third-party community PRs remain gated on human approval.

## User Stories

1. As a user running a heavy companion or task add-on (such as LunaTranslator with local OCR models), I want add-on updates to preserve my downloaded models and settings in `addon-data/<addonId>/`, and I want to choose whether to keep or delete that data when uninstalling.
2. As a user with a >4 GiB local tool archive, I want YumeShelf to import ZIP64 archives safely and warn me upfront if my drive lacks free disk space instead of failing mid-extraction.
3. As a user who already has a heavy tool installed on disk, I want to bind a companion/task add-on to my existing local executable via a native file picker instead of duplicating gigabytes into AppData.
4. As an add-on maintainer, I want tagging a new release in my repository to open a verified `yumeshelf/addon-registry` PR automatically, with official `yumeshelf/*` PRs auto-merging after live `sha256` verification.

## Implementation Decisions

- **Package Boundary (`AGENTS.md` + `packages/README.md`):** All headless domain logic (path containment, ZIP64 parsing, `statfs` pre-checks, manifest schema parsing, external executable validation, `InstalledAddonStore` persistence) MUST live in `packages/yume-addons/src/*` with zero Electron dependency. `src/main/` remains a thin Electron host adapter (native `dialog.showOpenDialog`, `app.getPath('userData')`, IPC validation).
- **Security Invariants (`!REF` Security):**
  - Keep `sha256` pinning and PR gating in `yumeshelf/addon-registry` as a hard supply-chain boundary; never allow unpinned dynamic remote URLs in the Marketplace.
  - External executable paths MUST be verified on every launch/task execution via `fs.realpath` + `fs.stat().isFile()`, reject `.bat`/`.cmd` and NUL bytes, enforce `allowedFileNames` when declared, and spawn strictly with `shell: false` and argument arrays.
  - Strip case-insensitive collisions for `YUMESHELF_ADDON_DATA_DIR` and `YUMESHELF_EXTERNAL_EXE` before injecting host env vars, and block both keys in `isBlockedCredentialEnvVar`.
- **Backward Compatibility:** All new manifest fields (`externalExecutable`), optional variant omission of `entryPoint`, and `InstalledAddonRecord.externalExecutablePath` remain backward-compatible within `manifestVersion: 1` and `InstalledAddonsEnvelope.schemaVersion: 1`.
- **Filesystem Safety (`!REF` EdgeCase):** `addon-data/<addonId>/` lives outside `addons/<addonId>/` so `transactionalDirectorySwap` never touches mutable user data. `ZipExtractor` reads ZIP64 headers via bounded `fs.readRange` slices (never loading archives into memory) and cleans up staging directories on `ENOSPC` / `AbortError`.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Adds sibling `addon-data/<addonId>/` directory provisioning and `YUMESHELF_ADDON_DATA_DIR` / `{{addonDataDir}}` injection for companion and task add-ons.
  - Extends uninstall confirmation UX in `AddonsManagerModal` with an opt-in checkbox to delete persistent add-on data (only shown when persistent data exists; default unchecked).
  - Extends `ZipExtractor` to parse ZIP64 archives (>4 GiB / >65,535 entries), perform `statfs` disk-space pre-checks, and accept configurable size caps.
  - Adds opt-in `externalExecutable` manifest capability, `InstalledAddonRecord.externalExecutablePath`, native file-picker IPCs, direct/wrapper execution support, and an External Executable binding row in `AddonDetailView`.
  - Adds live `sha256` PR verification, reusable maintainer submission workflow, and official `yumeshelf/*` auto-merge workflow in `yumeshelf/addon-registry`.

## Testing Decisions

- Headless in-memory unit/integration tests in `packages/yume-addons/tests/` using `InMemoryAddonFileSystem` (with injectable `statfs` available-bytes mock and synthetic ZIP64 fixtures) and `node:test`.
- Host service and IPC controller tests in `src/main/addons/addon-host-service.test.ts` and `src/main/ipc/controllers/addons.controller.test.ts` verifying `YUMESHELF_ADDON_DATA_DIR` / `YUMESHELF_EXTERNAL_EXE` collision stripping, `removeData` uninstall flag, and `senderFrame` / dialog validation.
- Renderer component tests in `src/renderer/components/modals/AddonsManagerModal.test.tsx`, `AddonDetailView.test.tsx`, and `src/renderer/i18n/locale-strings.test.ts`.
- CI fixture and CLI verification for `yumeshelf/addon-registry` (`scripts/verify-hashes.mjs` + `scripts/build-registry.mjs --check`).

## Out of Scope

- Removing `sha256` pinning or allowing unreviewed runtime binary downloads from third-party URLs in the Marketplace.
- Building a specific `yumeshelf/addon-lunatranslator` repository (separate add-on repo after Epic 23 lands).
- Scoped per-game pinning (`#32` in `yumeshelf.md`).

## Tickets

- `01.1` — Persistent Per-Add-on Data Directory & Uninstall Data Cleanup (`tickets/01.1-persistent-addon-data-dir.md`)
- `01.2` — ZIP64 Archive Extraction, Configurable Size Caps & Disk-Space Pre-Check (`tickets/01.2-zip64-and-disk-space-guards.md`)
- `01.3.1` — Headless External Executable Schema, Store, Validation & Dual Execution Mode (`tickets/01.3.1-external-executable-core-runtime.md`) *(Blocked by `01.1`)*
- `01.3.2` — External Executable Host IPC, Upgrade Preservation & Detail View UI (`tickets/01.3.2-external-executable-host-ipc-and-ui.md`) *(Blocked by `01.3.1`)*
- `02` — Add-on Registry Maintainer Automation & Trusted Auto-Merge (`tickets/02-registry-maintainer-automation.md`) *(Blocked by `01.3.1`)*

**Critical Path:** `01.1 -> 01.3.1 -> 01.3.2` (`01.2` runs in parallel from start; `02` runs in parallel with `01.3.2` once `01.3.1` lands).
