# PRD: Add-on Host Headless Extraction

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `4626768`
- **PR Base Branch:** `epic/addons-platform`
- **Upstream Prerequisite:** `docs/specs/23-addon-platform-heavy-tools-and-registry-ops` (merged at `4626768`)

## Problem Statement
`AGENTS.md` requires all headless domain logic to reside in `packages/*` while keeping `src/main/` strictly to thin Electron host adapters (IPC, `utilityProcess` bootstraps, OS/app paths, secret stores). Despite extracting core primitives into `@yumeshelf/addons` (`packages/yume-addons/`), two modules in `src/main/addons/` still accumulate substantial Electron-free domain logic (2,682 combined lines at `4626768`):
1. [`src/main/addons/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/src/main/addons/sent-requests-store.ts) (501 lines) implements JSON persistence, atomic write, corrupt-file quarantine, and GitHub issue URL generation for user-submitted add-on requests with zero Electron runtime dependencies, yet couples directly to `src/main/core/shared-io`, `src/main/library-state/scanner`, `src/shared/path-sanitizer`, and raw `node:fs/promises` (forcing an artificial `InMemoryAddonFileSystem -> fsPromises` shim in tests).
2. [`src/main/addons/addon-host-service.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts) (2,181 lines) imports zero `electron` modules yet bundles three disjoint domain orchestration clusters directly in `src/main/`:
   - Local/remote documentation reading (`getDoc` with symlink/containment checks, SSRF-validated streaming fetch, and `MAX_ADDON_DOC_BYTES` enforcement).
   - Catalog sync, per-addon serialization queues, `AsyncLocalStorage` download progress streaming, marketplace install/upgrade, local ZIP64 archive probing/import, uninstall (`removeData`), `hasAddonData`, `setPinned`/`setAutoUpdate`/`setExternalExecutable`, guarded auto-update execution, and `processPendingMigratedAddons`.
   - Game-session launch/teardown orchestration, per-game Unity/architecture variant resolution (`inspectExecutable` fallback), `addon-data/` provisioning, companion/task reserved `YUMESHELF_*` environment injection, startup crash recovery (`MAX_RECOVERY_CONCURRENCY`), and task enqueue mutual-exclusion coordination.

Leaving this logic in `src/main/` prevents pure in-memory headless testing across Windows, Linux, and macOS inside `@yumeshelf/addons`, duplicates persistence/queue plumbing, and erodes package boundaries as the add-on platform grows.

## Solution
Extract all Electron-free persistence and orchestration from `src/main/addons/` into cohesive, single-responsibility modules in `@yumeshelf/addons`, and reduce `AddonHostService` to a thin Electron host composition adapter:
1. Relocate `SentRequestsStore` into [`packages/yume-addons/src/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/sent-requests-store.ts) backed by `IAddonFileSystem` and `AddonLogger`, deleting [`src/main/addons/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/src/main/addons/sent-requests-store.ts).
2. Extract three cohesive headless coordinators into `@yumeshelf/addons` grouped by disjoint state, I/O, and lifecycle boundaries:
   - `AddonDocFetcher` ([`packages/yume-addons/src/doc-fetcher.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/doc-fetcher.ts))
   - `AddonCatalogCoordinator` ([`packages/yume-addons/src/catalog-coordinator.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/catalog-coordinator.ts))
   - `AddonSessionCoordinator` ([`packages/yume-addons/src/session-coordinator.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/session-coordinator.ts))
3. Cut over [`src/main/addons/addon-host-service.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts) to delegate domain operations to the extracted coordinators, keeping only Electron host wiring (`libraryState` + `buildLogicalGameId`, `playtimeSessionManager` session hooks, `AddonCredentialVault` / `safeStorage`, `createSanitizedAddonLogger`, `setGameAddonConfig`/`removeGameAddonConfig`, `dispose()`, and re-exported public types/constants) with 100% behavioral and IPC parity.

## User Stories
1. As a YumeShelf maintainer, I want all Electron-free add-on persistence and orchestration in `@yumeshelf/addons`, so that install, update, doc fetch, session launch, and task enqueue invariants are testable in-memory across Windows, Linux, and macOS without booting Electron.
2. As a YumeShelf developer, I want `src/main/addons/addon-host-service.ts` reduced to a thin Electron host adapter, so that future add-on features compose clean package coordinators instead of accreting onto a 2,181-line host monolith.
3. As a YumeShelf user, I want zero regressions in marketplace installs, local archive imports, updates, doc rendering (`README`/`CHANGELOG`/`LICENSE`), external executables, `addon-data/` cleanup, task execution, companion/shim hooks, or sent add-on requests.

## Implementation Decisions
- **Package Boundary (`AGENTS.md`):** `@yumeshelf/addons` MUST remain strictly Electron-free (`0` imports from `electron` or `src/`), dual ESM/CJS compatible (`tsup` + `tsc --emitDeclarationOnly`), and side-effect free (`"sideEffects": false`).
- **Explicit Named Exports & Strict Option Bags:** Export all new classes, functions, constants, and types explicitly from [`packages/yume-addons/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts) (NEVER use `export *`). Option interfaces MUST NOT declare loose index signatures (`[key: string]: unknown/any`).
- **Cohesive Secret-Based Decomposition:**
  - `SentRequestsStore` owns `sent-requests.json` schema validation, atomic persistence, corrupt-file quarantine, and GitHub issue URL construction over `IAddonFileSystem`.
  - `AddonDocFetcher` owns local symlink/containment-checked doc lookup (`README.md`, `CHANGELOG.md`, `LICENSE`/`LICENSE.md`/`LICENSE.txt`) and remote SSRF-validated streaming fetch with timeout/`AbortSignal` and `MAX_ADDON_DOC_BYTES` enforcement.
  - `AddonCatalogCoordinator` owns per-addon serialization (`enqueueForAddon` with read-only `getPendingQueueCount()` inspection seam), `inFlightSyncPromise` deduplication, `lastKnownCatalog`, `AsyncLocalStorage` download progress streaming, `install`, `importLocalArchive` (using `ZipExtractor.readEntryBuffer` + `localArchiveMaxUncompressedBytes`), `uninstall` (`removeData` + `addonDataDir`), `hasAddonData`, `setPinned`, `setAutoUpdate`, `setExternalExecutable`, guarded auto-update (`runGuardedAutoUpdateForAddon`), and `processPendingMigratedAddons`.
  - `AddonSessionCoordinator` owns `activeSessionGameDirs`, `launchingGameKeys`, per-game variant resolution (`hasPerGameVariantDiscriminators`, `selectVariantIndex`, `inspectExecutable` defaulting to `YumeEngine.inspectExecutable`), `ensureAddonDataDir`, `prepareGameLaunch` (with companion/session rollback), `terminateGameSession`, `recoverCrashedSessions` (`MAX_RECOVERY_CONCURRENCY`), and `enqueueTask` (action/input validation, `interpolateTaskArgs`, pre-enqueue `CREDENTIAL_MISSING` check, synchronous `TASK_GAME_ACTIVE_CONFLICT` guard, reserved `YUMESHELF_*` env stripping/injection, lazy `resolveEnv`).
- **Dependency Inversion Seams (Narrow Host Ports):**
  - `IAddonGameLibraryPort`: `getGameEngine(gameKey)`, `isAddonUsedByActiveGame(addonId)`, `pruneAddonFromAllGames(addonId)`, `getPendingMigratedAddons?()`, `clearPendingMigratedAddon?()`.
  - `IAddonSessionGamePort`: `getGameRecord(gameKey)` (returning minimal `SessionGameRecordView`), `listAllGameFolderPaths()`, `isGameActive(gameKey)`.
  - `IAddonCredentialClearPort` (`clearAddonCredentials(addonId)`) for `AddonCatalogCoordinator` and `IAddonCredentialReadPort` (`getStatus(addonId, schema)`, `resolveEnvForAddon(addonId, schema)`) for `AddonSessionCoordinator`.
  - `IAddonTaskControlPort` (`hasTaskForAddon(addonId)`, `cancelByAddon(addonId)`) for `AddonCatalogCoordinator`.
  - Package-owned session launch DTOs (`GameLaunchContext`, `GameLaunchAddonResult`, `GameSessionTerminatedContext`) keeping `@yumeshelf/addons` free of `@yumeshelf/playtime` or `src/main/` imports.
  - `AddonHostService` supplies host-bound adapters for `libraryState`, `playtimeSessionManager`, `AddonCredentialVault` (including `FUTURE_SCHEMA_VERSION` translation during uninstall), `sanitizeUserPaths` (error message redaction callback for `install` progress errors and logger output), and lifecycle `AbortSignal`.
- **1-to-1 Decommissioning & Caller Parity:** Every public method, exported constant, and exported type on `AddonHostService` MUST remain source-compatible for [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts), [`src/main/ipc/controllers/addons.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), [`src/main/ipc/types.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/types.ts), [`src/main/window/app-lifecycle.ts`](file:///d:/Projects/YumeShelf/src/main/window/app-lifecycle.ts), and all existing test suites.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Internal module placement and package exports only (`SentRequestsStore`, `AddonDocFetcher`, `AddonCatalogCoordinator`, and `AddonSessionCoordinator` move from `src/main/addons/` to `@yumeshelf/addons`; `SentRequestsStoreOptions.fs` changes from a partial `node:fs/promises` subset to `IAddonFileSystem`, defaulting to `NodeAddonFileSystem`). Zero user-facing UI, IPC channel, error code, or persisted data schema changes.

## Testing Decisions
- **Headless Package Tests (`packages/yume-addons/tests/`):** Add dedicated unit test suites (`sent-requests-store.test.ts`, `doc-fetcher.test.ts`, `catalog-coordinator.test.ts`, `session-coordinator.test.ts`) using `InMemoryAddonFileSystem` and injected port stubs across `win32`, `linux`, and `darwin` `targetPlatform` values without host filesystem or Electron dependencies.
- **Dual-Format Export Smoke (`packages/yume-addons/tests/exports-smoke.test.ts`):** Verify all newly exported classes, functions, and constants resolve identically in both ESM (`dist/index.js`) and CJS (`dist/index.cjs`).
- **Host & IPC Regression Parity:** Keep [`src/main/addons/addon-host-service.test.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts) (all 3,687 lines), [`src/main/addons/addon-credential-vault.test.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-credential-vault.test.ts), [`src/main/ipc/controllers/addons.controller.test.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts), and [`src/main/window/app-lifecycle.test.ts`](file:///d:/Projects/YumeShelf/src/main/window/app-lifecycle.test.ts) green without weakening or deleting behavioral assertions.

## Out of Scope
- Extracting [`src/main/addons/addon-credential-vault.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-credential-vault.ts) (directly wraps Electron `safeStorage`).
- Extracting [`src/main/ipc/controllers/addons.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts) (directly wraps Electron `ipcMain`, `dialog`, `shell`, and sender-frame validation).
- Changing any add-on manifest schema, IPC channel signature, persisted JSON schema (`installed.json`, `sent-requests.json`, `registry-cache.json`), or renderer UI.
- Implementing unrelated add-on features (e.g., scoped per-game pinning `#32`).

## Tickets
- `01` — Extract `SentRequestsStore` to `@yumeshelf/addons` (`tickets/01-extract-sent-requests-store.md`) — *Blocked by: None*
- `02.1` — Extract Shared Path/Validation Utilities & `AddonDocFetcher` (`tickets/02.1-extract-path-utils-and-doc-fetcher.md`) — *Blocked by: None (parallel with `01`)*
- `02.2` — Extract `AddonCatalogCoordinator` to `@yumeshelf/addons` (`tickets/02.2-extract-catalog-coordinator.md`) — *Blocked by: `02.1`*
- `02.3` — Extract `AddonSessionCoordinator` to `@yumeshelf/addons` (`tickets/02.3-extract-session-coordinator.md`) — *Blocked by: `02.1` (parallel with `02.2`)*
- `03` — Cut Over `AddonHostService` to Thin Electron Adapter (`tickets/03-thin-addon-host-adapter.md`) — *Blocked by: `01`, `02.1`, `02.2`, `02.3`*

**Critical Path:** `02.1 -> 02.2 -> 03` (`01` runs in parallel from start; `02.3` runs in parallel with `02.2` after `02.1`).

> **Parallel Branch Note:** Parallel ticket pairs (`01` || `02.1`, and `02.2` || `02.3`) each append named exports to [`packages/yume-addons/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts) and assertions to [`packages/yume-addons/tests/exports-smoke.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/exports-smoke.test.ts); expect trivial additive merge conflict resolution on those two files when rebasing parallel branches.
