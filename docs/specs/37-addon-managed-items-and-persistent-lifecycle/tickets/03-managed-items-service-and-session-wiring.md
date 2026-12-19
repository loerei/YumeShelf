# 03 — Headless `ManagedItemsService` & `AddonSessionCoordinator` Reconciliation Wiring

## Epic
PRD: Add-on Managed Items, Capability-Based Manifests, Actions Tab & Persistent Lifecycle

## Status
planned

## Blocked by
- `02` — Persistent Desired-State `AddonLifecycleEngine` (`v2` Journal, `O(1)` `directorySwap` & Crash Recovery)

## What to Build
> **Scope Guard:** Implement only `ManagedItemsService` and `AddonSessionCoordinator` updates inside `packages/yume-addons/src/` (plus tests and barrel exports); do NOT touch Electron host adapters (`src/main/`) or renderer UI (`src/renderer/`).

Build the headless `ManagedItemsService` for scanning, sizing, and safely deleting manifest-declared managed items (with automatic active-state revert before deleting active swapped directories or deployed shims), and wire `AddonSessionCoordinator` to support `composite` tasks, `directorySwap` resolution, 3-tier `cleanOnExit` policy resolution, and selective exit reconciliation.

- [ ] 1. **Headless `ManagedItemsService`**:
  - **Files:** **[NEW]** [managed-items.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/managed-items.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Define and export DTOs:
    ```ts
    export interface ManagedItemEntry {
      readonly id: string;
      readonly label: string;
      readonly relPath: string;
      readonly root: AddonItemRoot;
      readonly sizeBytes: number;
      readonly fileCount: number;
      readonly isActive: boolean;
      readonly swapTarget?: string;
      readonly metadata?: Readonly<Record<string, string>>;
    }

    export interface ManagedItemCategorySnapshot {
      readonly categoryId: string;
      readonly label: string;
      readonly description?: string;
      readonly kind: AddonItemKind;
      readonly selectableAs?: string;
      readonly items: readonly ManagedItemEntry[];
    }

    export interface GameAddonItemsSnapshot {
      readonly gameKey: string;
      readonly addonId: string;
      readonly hasPersistedDeployment: boolean;
      readonly categories: readonly ManagedItemCategorySnapshot[];
    }
    ```
  - Implement `ManagedItemsService` as a **first-class peer service** (parallel to `AddonCatalogCoordinator`, called directly by `AddonHostService` rather than wrapped via shallow pass-throughs in `AddonSessionCoordinator`) taking `{ fs, addonDataDir, installedStore, lifecycleEngine, gamePort, hasBlockingTaskForGame, isGameLaunching?, maxScanDepth?, maxScanEntries?, targetPlatform?, logger? }` (parameterizing scan bounds with defaults `maxScanDepth = 16`, `maxScanEntries = 50_000` for deterministic tests):
    - `listItemsForGameAddon(gameKey, addonId)`:
      - Resolves `gameDir` from `gamePort.getGameRecord(gameKey)` and installed manifest from `installedStore.load()`; reads persisted state via `lifecycleEngine.readGameAddonState(gameDir)` to detect `hasPersistedDeployment` and any `activeSwap` / deployed shims for `addonId`.
      - Computes `gameHash = computeGameDirHash(gameDir, targetPlatform)` for `{{gameHash}}` path interpolation.
      - Scans each category in `manifest.itemsSchema ?? []` using exhaustive `switch (category.kind)` over the Discriminated Union:
        - `kind === 'deployed-shims'`: if journal entry exists for `addonId` with `deployedFiles.length > 0`, emits a single summary item (`id: 'deployed-shims'`, `isActive: true`, sum of existing deployed file sizes and count); otherwise empty `items: []`.
        - `kind === 'directory-pattern'`: resolves each pattern's parent directory strictly inside `rootReal` (`gameDirReal` or `addonDataDirReal`), matches non-symlink directories matching the pattern prefix, extracts `id` (the suffix after the prefix, e.g. `data.yumeshelf-en` -> `en`), reads optional `descriptorFile` (capped at 64 KB, prototype-pollution guarded; validates optional `swapTarget` against `manifest.directorySwap?.targetCandidates`), and computes bounded recursive `sizeBytes`/`fileCount` (using injected `maxScanDepth`/`maxScanEntries`, skipping symlinks). If `activeSwap` in the journal belongs to this `categoryId`, also includes the active item (`id: activeSwap.activeItemId`, `isActive: true`, `relPath: activeSwap.targetRelPath`, reading its descriptor & size from `targetRelPath`) so active selections always stay visible.
        - `kind === 'path'`: resolves each interpolated relative path strictly inside `rootReal`; for each existing non-symlink file/directory, reports `id` (normalized relative path), `label` (basename or category label), `sizeBytes`, `fileCount`, `isActive: false`.
    - `deleteItem(gameKey, addonId, categoryId, itemId)`:
      - Enforces active-game & blocking-task lock (`gamePort.isGameActive(gameKey) || isGameLaunching?.(gameKey) || hasBlockingTaskForGame(gameKey)` -> throws `TASK_GAME_ACTIVE_CONFLICT`).
      - Validates `categoryId` exists in `manifest.itemsSchema` and resolves the matching item strictly through the same scanned/contained path rules (never trusting raw paths from callers).
      - If `kind === 'deployed-shims'`: calls `lifecycleEngine.revertAddonDeployment(gameDir, addonId)`.
      - If `item.isActive === true` (active `directorySwap` item): calls `lifecycleEngine.revertAddonDeployment(gameDir, addonId)` first so the original game directory is restored and the item returns to its dormant path (`activeSwap.activeItemRelPath`), then verifies containment and deletes the dormant item directory via `fs.rm(..., { recursive: true, force: true })`.
      - Otherwise verifies realpath containment (and non-symlink) and deletes via `fs.rm(..., { recursive: true, force: true })`.
      - Returns `{ deleted: boolean; clearedSettingKey?: string; clearedSettingValue?: string }` so callers can clear stale `GameAddonConfig.settings[selectableAs]` if the deleted item was selected.
    - `cleanPersistedDeployment(gameKey, addonId)`: enforces the same active-game/launching/task lock, then delegates to `lifecycleEngine.revertAddonDeployment(gameDir, addonId)` (single destructive revert action for persisted deployed files/swaps).
    - `revertAllPersistedForAddon(addonId)`: sweeps deduplicated normalized folders from `gamePort.listAllGameFolderPaths()`, checks `lifecycleEngine.readGameAddonState(gameDir)`, and reverts any persisted deployment for `addonId` (used by host uninstall flow so uninstalling an add-on never orphans deployed shims or active swaps).
  - Export `ManagedItemsService` and its public DTOs via explicit named exports in `index.ts`.

- [ ] 2. **Wire `AddonSessionCoordinator` for Persistent Lifecycle, `composite` Tasks, Pre-Task Swap Revert & `directorySwap`**:
  - **Files:** **[MODIFY]** [session-coordinator.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/session-coordinator.ts)
  - Add optional `getGlobalCleanOnExitMode?: () => AddonCleanOnExitGlobalMode` and `managedItems?: ManagedItemsService` to `AddonSessionCoordinatorOptions`, and expose `isGameLaunching(gameKey: string): boolean` for `ManagedItemsService` lock coordination.
  - Update `prepareGameLaunch(context)`:
    - Even when `enabledConfigs.length === 0`, check if `.yumeshelf-session.json` exists in `gameDir` and call `lifecycleEngine.prepareLaunch(gameDir, [])` so previously persisted add-ons that were toggled OFF are cleanly reverted before game launch.
    - For each enabled add-on, resolve `cleanOnExit = resolveEffectiveCleanOnExit({ globalMode, manifestDefault: manifest.cleanOnExitDefault, perGameOverride: cfg.cleanOnExit })`.
    - When `manifest.directorySwap` is declared (capability-driven, zero `manifest.strategy` check): resolve selected item ID from `cfg.settings?.[directorySwap.selectionSettingKey]`; if present and non-empty, look up the matching item (dormant or already active in journal) via `managedItems` / containment-checked pattern resolution and pass `swapSelection` into `AddonDesiredInput` (if `selectionSettingKey` is unset, skip swap; if set to a missing item, log warning and revert any stale swap for that add-on so game launches in original language safely).
  - Update `terminateGameSession(context)`:
    - Stop companions as before, then re-read `gamePort.getGameRecord(gameKey)` and `getGlobalCleanOnExitMode()` and call `lifecycleEngine.reconcileOnExit(gameDir, { shouldCleanAddon })` where `shouldCleanAddon(addonId, entry)` returns `true` iff the add-on is now disabled/uninstalled OR its resolved `cleanOnExit === true`.
  - Update `enqueueTask(params)`:
    - Accept any manifest with `resolveAddonCapabilities(manifest).hasActions === true` (zero `manifest.strategy === 'task' | 'composite'` branching), supporting `variant.runtime` (`'native' | 'node'`) uniformly.
    - **Pre-Task Active-Swap Auto-Revert:** Whenever `manifest.directorySwap` is declared, check `lifecycleEngine.readGameAddonState(gameDir)` before enqueuing the task; if `addonId` currently has an `activeSwap` (and the game is not active/launching), call `lifecycleEngine.revertAddonDeployment(gameDir, addonId)` (`O(1)`) first so the task always reads pristine original game files and can safely re-generate the previously active language without rename collisions or knowledge of `.yumeshelf-orig`.
    - Preserve the synchronous active-game lock (`isGameActive(gameKey) || launchingGameKeys.has(gameKey)`) whenever `mutatesGameFiles !== false` OR an active `directorySwap` revert is required.

- [ ] 3. **Unit & Integration Tests**:
  - **Files:** **[NEW]** [managed-items.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/managed-items.test.ts), **[MODIFY]** [session-coordinator.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/session-coordinator.test.ts)
  - Test `ManagedItemsService`: scanning all 3 kinds (`directory-pattern`, `path` with `{{gameHash}}`, `deployed-shims`), descriptor parsing & size cap, injected scan bounds (`maxScanDepth`/`maxScanEntries`), active swapped item visibility, deleting an active swapped item (auto-reverts original `data/` first, then removes dormant item and reports `clearedSettingKey`), symlink & path-escape rejection, active-game/launching/task lock rejection, `cleanPersistedDeployment`, and `revertAllPersistedForAddon`.
  - Test `AddonSessionCoordinator`: `composite` add-on enqueueing `runtime: 'node'` tasks, pre-task auto-revert of `activeSwap` before running a task (proving pristine `data/` and dormant `data.yumeshelf-en/` restored before task starts), `prepareGameLaunch` reverting persisted add-on when `enabledConfigs` becomes empty, and `terminateGameSession` preserving `cleanOnExit: false` add-ons while cleaning `cleanOnExit: true` add-ons.

## Acceptance Criteria
- [ ] `ManagedItemsService` operates as a peer service scanning author-defined Discriminated Union categories (`directory-pattern`, `path` with `{{gameHash}}`, `deployed-shims`), keeps active swapped items visible with `isActive: true`, enforces active-game/launching/task locks, rejects symlinks/path escapes, auto-reverts active deployments before deleting active items, and supports `revertAllPersistedForAddon`.
- [ ] `AddonSessionCoordinator` dispatches task enqueueing (`runtime: 'node' | 'native'`) and `directorySwap` purely from manifest capabilities (zero `manifest.strategy` branching), automatically reverts an active `directorySwap` for `addonId` before executing a task, resolves 3-tier `cleanOnExit` policy on launch and exit, and reverts disabled persisted add-ons even when zero add-ons remain enabled.
- [ ] Execute automated verification command: `npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck`.

## Verification Command
```bash
npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck
```
