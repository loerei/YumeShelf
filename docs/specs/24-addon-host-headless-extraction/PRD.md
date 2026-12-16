# PRD: Add-on Host Headless Extraction

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `c27c1dc`
- **PR Base Branch:** `epic/addons-platform`
- **Upstream Prerequisite:** `docs/specs/23-addon-platform-heavy-tools-and-registry-ops`

## Problem Statement
`AGENTS.md` requires all headless domain logic to reside in `packages/*` while keeping `src/main/` strictly to thin Electron host adapters (IPC, `utilityProcess` bootstraps, OS/app paths, secret stores). Despite extracting core primitives into `@yumeshelf/addons` (`packages/yume-addons/`), two Electron-host modules in `src/main/addons/` still accumulate substantial Electron-free domain logic:
1. `src/main/addons/sent-requests-store.ts` (~501 lines) implements JSON persistence and schema handling for user-submitted add-on requests with zero Electron runtime dependencies.
2. `src/main/addons/addon-host-service.ts` (~2,047 lines) bundles pure orchestration logic (local archive import probing/validation, task variant resolution and enqueueing, guarded auto-update loops, companion/shim lifecycle coordination, and Epic 23 heavy-tool/external-executable runtime wiring) alongside Electron host concerns (`app.getPath`, `BrowserWindow` broadcasts, `safeStorage`).

Leaving this logic in `src/main/` prevents pure in-memory headless testing across OSes, duplicates dependency wiring, and erodes package boundaries as the add-on platform grows.

## Solution
Extract all Electron-free add-on persistence and orchestration from `src/main/addons/` into `@yumeshelf/addons` (`packages/yume-addons/`), and thin `AddonHostService` into a minimal Electron host adapter:
1. Relocate sent-requests persistence (`SentRequestsStore`) into `@yumeshelf/addons` over `IAddonFileSystem`, deleting `src/main/addons/sent-requests-store.ts`.
2. Extract cohesive headless orchestration coordinators into `@yumeshelf/addons` (covering local archive import, task enqueue/variant resolution, guarded auto-update orchestration, and companion/shim/external-executable session lifecycle coordination), parameterized by narrow injected seams (`IAddonFileSystem`, credential-provider interface, event emitter callbacks, and `targetPlatform`).
3. Cut over `src/main/addons/addon-host-service.ts` to delegate domain operations to `@yumeshelf/addons`, keeping only Electron-specific wiring (`app.getPath`, `BrowserWindow` broadcasts, `AddonCredentialVault` / `safeStorage`, and IPC adapter methods) with 100% behavioral and IPC parity.

## User Stories
1. As a YumeShelf maintainer, I want all Electron-free add-on orchestration and persistence in `@yumeshelf/addons`, so that add-on lifecycle behavior can be tested in-memory across Windows, Linux, and macOS without booting Electron.
2. As a YumeShelf developer, I want `src/main/addons/addon-host-service.ts` reduced to a thin Electron adapter, so that adding new add-on capabilities does not require navigating or modifying a 2,000-line host monolith.
3. As a YumeShelf user, I want zero regressions in marketplace installs, local archive imports, updates, task execution, companion/shim hooks, or sent add-on requests after the internal extraction.

## Implementation Decisions
- **Package Boundary (`AGENTS.md`):** `@yumeshelf/addons` MUST remain strictly Electron-free (`0` imports from `electron`) and dual ESM/CJS compatible.
- **Cohesive Decomposition (`!REF ARCH`):** Split extracted orchestration by cohesive design decision / lifecycle boundary (e.g., sent-requests store, archive/install/update coordinator, task/companion runtime coordinator) rather than copying `AddonHostService` verbatim as a single god-class into `packages/yume-addons/`.
- **Dependency Inversion Seams:** Express host-only capabilities (encrypted secret lookup via `AddonCredentialVault`, UI/window event broadcasting, OS path resolution, native file dialogs) as narrow injected interfaces/callbacks rather than leaking Electron types into `@yumeshelf/addons`.
- **1-to-1 Decommissioning Parity:** Every removed file or moved responsibility in `src/main/addons/` MUST map 1-to-1 to a replacement seam in `@yumeshelf/addons`, preserving all existing IPC channels, DTOs, error codes, and renderer UXUI.

## Upstream Assumptions
- Epic 23 (`docs/specs/23-addon-platform-heavy-tools-and-registry-ops`) has landed on `epic/addons-platform`, including persistent `addon-data/<addonId>/`, `ZipExtractor.readEntryBuffer` / ZIP64 / `statfs` disk-space guards, and `externalExecutable` runtime/host/UI support.
- `AddonCredentialVault` (`src/main/addons/addon-credential-vault.ts`) and `addons.controller.ts` (`src/main/ipc/controllers/addons.controller.ts`) remain in `src/main/` as legitimate Electron host adapters (`safeStorage`, `ipcMain`, `dialog`).
- `@yumeshelf/addons` continues to export `IAddonFileSystem`, `MockAddonFileSystem`, `InstalledAddonStore`, `AddonInstaller`, `AddonLifecycleEngine`, `CompanionSupervisor`, and `TaskRunnerService`.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Internal module placement and package exports only (`SentRequestsStore` and headless orchestration coordinators move from `src/main/addons/` to `@yumeshelf/addons`). Zero user-facing UI, IPC channel, or persisted data schema changes.

## Testing Decisions
- **Headless Package Tests:** Move and expand unit tests in `packages/yume-addons/tests/` using `MockAddonFileSystem` and injected stubs to cover Windows, Linux, and macOS paths without host filesystem or Electron dependencies.
- **Host Parity Tests:** Keep `src/main/addons/addon-host-service.test.ts` and `src/main/ipc/controllers/addons.controller.test.ts` green as integration/contract guards proving zero behavioral drift across the Electron adapter seam.
- **Export Smoke Verification:** Verify all new `@yumeshelf/addons` exports resolve in both ESM and CJS via `packages/yume-addons/tests/exports-smoke.test.ts`.

## Out of Scope
- Extracting `src/main/addons/addon-credential-vault.ts` (depends directly on Electron `safeStorage`).
- Extracting `src/main/ipc/controllers/addons.controller.ts` (depends directly on Electron `ipcMain` and `dialog`).
- Changing any add-on manifest schema, IPC channel signature, persisted file format, or renderer UI.
- Reconciling or implementing unrelated add-on features (e.g. scoped per-game pinning `#32`).

## Tickets
- `01` — Extract `SentRequestsStore` to `@yumeshelf/addons` (`tickets/01-extract-sent-requests-store.md`)
- `02` — Extract Headless Add-on Orchestration to `@yumeshelf/addons` (`tickets/02-extract-addon-orchestration.md`)
- `03` — Cut Over `AddonHostService` to Thin Electron Adapter (`tickets/03-thin-addon-host-adapter.md`)
