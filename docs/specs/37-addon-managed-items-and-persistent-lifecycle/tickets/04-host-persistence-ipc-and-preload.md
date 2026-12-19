# 04 — Host Persistence (`LibraryConfig` + `GameAddonConfig`), `AddonHostService`, IPC Controller & Preload Bridge

## Epic
PRD: Add-on Managed Items, Capability-Based Manifests, Actions Tab & Persistent Lifecycle

## Status
planned

## Blocked by
- `03` — Headless `ManagedItemsService` & `AddonSessionCoordinator` Reconciliation Wiring

## What to Build
> **Scope Guard:** Keep all headless logic inside `@yumeshelf/addons`; limit `src/main/` strictly to thin Electron persistence, IPC ingress/validation, active-game lock delegation, and preload bridge exposure. Preserve all existing `library_db.json` fields, IPC channels, and security checks.

Wire persistent global `addonCleanOnExitMode` and per-game `GameAddonConfig.cleanOnExit` persistence into `library-state`, connect `AddonHostService` to `ManagedItemsService` and `AddonSessionCoordinator`, and expose the 3 new managed-items IPC channels (`addons:list-items`, `addons:delete-item`, `addons:clean-deployed`) through `AddonsIpcController` and `src/preload.ts`.

- [ ] 1. **Global & Per-Game `cleanOnExit` Persistence (`library-state` & `src/shared/`)**:
  - **Files:** **[MODIFY]** [scanner.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts), **[MODIFY]** [config.ts](file:///d:/Projects/YumeShelf/src/main/library-state/config.ts), **[MODIFY]** [continuity.ts](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts), **[MODIFY]** [actions.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts), **[MODIFY]** [game.ts](file:///d:/Projects/YumeShelf/src/shared/types/game.ts)
  - Add `addonCleanOnExitMode?: AddonCleanOnExitGlobalMode` (`'default' | 'always' | 'never'`, defaulting to `'default'`) to `LibraryConfig` in `src/main/library-state/scanner.ts` and `src/shared/types/game.ts`, allowlist `'addonCleanOnExitMode'` in `PERMISSIBLE_CONFIG_KEYS` (`src/main/library-state/config.ts`), and normalize invalid values to `'default'` inside `normalizeLibraryConfigShape` (zero schema-version break on `library_db.json`).
  - Update `normalizeGameAddons` / `mergeGameAddons` in `src/main/library-state/continuity.ts` and `setGameAddonConfig` in `src/main/library-state/actions.ts` to preserve and validate optional `cleanOnExit?: 'inherit' | boolean` (normalizing `'inherit'` or invalid values to `undefined` or `'inherit'` consistently across active and archived games).

- [ ] 2. **`AddonHostService`, IPC Controller & Preload Exposure**:
  - **Files:** **[MODIFY]** [addon-host-service.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts), **[MODIFY]** [addons.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), **[MODIFY]** [ipc.d.ts](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts), **[MODIFY]** [preload.ts](file:///d:/Projects/YumeShelf/src/preload.ts)
  - In `AddonHostService`:
    - Construct `ManagedItemsService` as a direct peer service (sharing `addonDataDir`, `fs`, `installedStore`, `lifecycleEngine`, `gamePort`, `hasBlockingTaskForGame: (k) => taskRunner.hasBlockingTaskForGame(k)`, and `isGameLaunching: (k) => sessionCoordinator.isGameLaunching(k)`), and pass `managedItems` + `getGlobalCleanOnExitMode: () => this.getGlobalCleanOnExitMode()` (reading normalized `libraryState.getConfig().addonCleanOnExitMode ?? 'default'`) into `AddonSessionCoordinator`.
    - Expose thin host methods delegating directly to `managedItemsService`:
      - `listGameAddonItems(gameKey: string, addonId: string): Promise<GameAddonItemsSnapshot>`
      - `deleteGameAddonItem(gameKey: string, addonId: string, categoryId: string, itemId: string): Promise<GameAddonItemsSnapshot>` (serialized via `catalogCoordinator.enqueueForAddon`; delegates to `managedItemsService.deleteItem` which enforces active-game/launching/task locks; if `clearedSettingKey` is returned and matches `gameAddonConfig.settings?.[clearedSettingKey]`, clears that key via `libraryState.setGameAddonConfig` and returns the refreshed `GameAddonItemsSnapshot`).
      - `cleanGameAddonDeployment(gameKey: string, addonId: string): Promise<GameAddonItemsSnapshot>` (serialized via `catalogCoordinator.enqueueForAddon`; delegates to `managedItemsService.cleanPersistedDeployment` and returns the refreshed snapshot).
    - **Pre-Uninstall Persistence Cleanup Sweep:** In `uninstall(addonId, options)`, after verifying `!isAddonUsedByActiveGame(addonId)` and before removing `addonId` from `installed.json` and pruning `library_db.json`, call `await this.managedItemsService.revertAllPersistedForAddon(addonId)` so no persisted shims or active `directorySwap` deployments are ever left orphaned across non-running games.
    - Ensure `setGameAddonConfig` accepts and validates optional `cleanOnExit?: 'inherit' | boolean` on incoming IPC config updates while preserving existing active-game lock and `settings` sanitization.
  - In `AddonsIpcController` (`src/main/ipc/controllers/addons.controller.ts`):
    - Register 3 new `ipcMain.handle` channels (each guarded by `assertAllowedSenderFrame(event, channel)` and strict string payload validation):
      1. `addons:list-items` -> `{ gameKey, addonId }`
      2. `addons:delete-item` -> `{ gameKey, addonId, categoryId, itemId }`
      3. `addons:clean-deployed` -> `{ gameKey, addonId }`
    - Validate `cleanOnExit` (`undefined | 'inherit' | boolean`) on `addons:set-game-config`.
  - In `src/shared/types/ipc.d.ts` and `src/preload.ts`:
    - Export/re-export `AddonCleanOnExitGlobalMode`, `GameAddonCleanOnExitOverride`, `ManagedItemEntry`, `ManagedItemCategorySnapshot`, `GameAddonItemsSnapshot`, and expose `listGameAddonItems`, `deleteGameAddonItem`, `cleanGameAddonDeployment` on `window.electronAPI`.

- [ ] 3. **Main-Process & IPC Unit Tests**:
  - **Files:** **[MODIFY]** [actions-addons.test.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions-addons.test.ts), **[MODIFY]** [addon-host-service.test.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts), **[MODIFY]** [addons.controller.test.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts)
  - Test `addonCleanOnExitMode` persistence & invalid-value normalization in `LibraryConfig`, `GameAddonConfig.cleanOnExit` preservation across `setGameAddonConfig` / `normalizeGameAddons`, `AddonHostService` active-game lock rejection, stale `selectableAs` setting clearing on `deleteGameAddonItem`, pre-uninstall `revertAllPersistedForAddon` sweep restoring persisted shims/swaps across non-running games before uninstall completes, and `AddonsIpcController` sender-frame & ingress payload checks for all 3 new channels + `addons:set-game-config` `cleanOnExit` validation.

## Acceptance Criteria
- [ ] `LibraryConfig.addonCleanOnExitMode` (`'default' | 'always' | 'never'`) and `GameAddonConfig.cleanOnExit` (`'inherit' | boolean`) persist cleanly in `library_db.json` and normalize invalid/legacy values safely without data loss.
- [ ] `addons:list-items`, `addons:delete-item`, and `addons:clean-deployed` enforce `assertAllowedSenderFrame`, validate all arguments, block destructive mutations while the target game is running, auto-clear stale `selectableAs` setting keys on active-item deletion, and return refreshed `GameAddonItemsSnapshot` payloads via `window.electronAPI`; uninstalling an add-on reverts all persisted deployments across non-running games before removing the add-on record.
- [ ] Execute automated verification command: `npm run typecheck && npx vitest run src/main/library-state/actions-addons.test.ts src/main/addons/addon-host-service.test.ts src/main/ipc/controllers/addons.controller.test.ts`.

## Verification Command
```bash
npm run typecheck && npx vitest run src/main/library-state/actions-addons.test.ts src/main/addons/addon-host-service.test.ts src/main/ipc/controllers/addons.controller.test.ts
```
