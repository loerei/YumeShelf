# 03 — Cut Over `AddonHostService` to Thin Electron Adapter

## Epic
PRD: Add-on Host Headless Extraction

## Status
planned

## Blocked by
- `01` — Extract `SentRequestsStore` to `@yumeshelf/addons`
- `02.1` — Extract Shared Path/Validation Utilities & `AddonDocFetcher` (also transitively required via `02.2` and `02.3`; supplies `AddonDocFetcher`, `normalizeGameDirPath`, and `resolveDefaultAddonDataDir`)
- `02.2` — Extract `AddonCatalogCoordinator` to `@yumeshelf/addons`
- `02.3` — Extract `AddonSessionCoordinator` to `@yumeshelf/addons`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Thin `AddonHostService` Electron Host Adapter**:
  - **Files:** **[MODIFY]** [`src/main/addons/addon-host-service.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts)
  - Replace inline doc-fetching, catalog/install/import/uninstall/auto-update/migration orchestration, and session/companion/task/recovery orchestration in `AddonHostService` with delegation to `AddonDocFetcher`, `AddonCatalogCoordinator`, `AddonSessionCoordinator`, `SentRequestsStore`, and `resolveDefaultAddonDataDir` imported from `@yumeshelf/addons` (deleting duplicated `dirnameCrossPlatform` / `resolveDefaultAddonDataDir` helpers from `src/main/`).
  - Pass `signal: this.disposeAbortController.signal` to all three coordinators (`AddonDocFetcher`, `AddonCatalogCoordinator`, `AddonSessionCoordinator`), pass `sanitizeErrorMessage: (msg) => sanitizeUserPaths(msg)` to `AddonCatalogCoordinator`, pass `getLastKnownCatalog: () => this.catalogCoordinator.getLastKnownCatalog()` and `setLastKnownCatalog: (addons) => this.catalogCoordinator.setLastKnownCatalog(addons)` to `AddonDocFetcher`, and forward all optional `AddonHostServiceOptions` overrides (`docFetchTimeoutMs` to `AddonDocFetcher`, `localArchiveMaxUncompressedBytes`, `registryClient`, `installedStore`, `lifecycleEngine`, `companionSupervisor`, `taskRunner`, `inspectExecutable`, plus `options.installer` and `options.localArchiveImporter` to `AddonCatalogCoordinator` only when provided by the caller rather than instantiating a default `AddonInstaller` inside `AddonHostService`, so `AddonCatalogCoordinator` constructs the default `AddonInstaller` wired to its internal `createProgressAwareFetch()`).
  - Retain strictly Electron/main-host responsibilities in `src/main/addons/addon-host-service.ts`:
    - `createSanitizedAddonLogger` / `sanitizeLoggerContext` wrapping `sanitizeUserPaths` and `extractSanitizedCauseChain` from `src/shared/path-sanitizer`.
    - Wiring `libraryState` (including `buildLogicalGameId` for `isAddonUsedByActiveGame`) into `IAddonGameLibraryPort` and `IAddonSessionGamePort`.
    - Wiring `playtimeSessionManager.registerSessionLifecycleHook` (`onBeforeLaunch` -> `sessionCoordinator.prepareGameLaunch`, `onSessionTerminated` -> `sessionCoordinator.terminateGameSession`).
    - Wiring `AddonCredentialVault` (`safeStorage`) into `IAddonCredentialClearPort` (catalog) and `IAddonCredentialReadPort` (session) and exposing `getAddonCredentialsStatus`, `setAddonCredential`, and `deleteAddonCredential`. Inside `AddonHostService`'s `IAddonCredentialClearPort.clearAddonCredentials(addonId)` adapter, catch `credErr instanceof Error && credErr.message === 'FUTURE_SCHEMA_VERSION'`, log the sanitized warning via `this.logger.warn('[ADDONS][UNINSTALL] Skipping credential clear in future-schema mode', ...)`, and return without throwing (rethrowing all other errors).
    - Coordinating `setGameAddonConfig` / `removeGameAddonConfig` (serialized through `catalogCoordinator.enqueueForAddon` with active-game guard), exposing `public getPendingAddonQueueCount(): number { return this.catalogCoordinator.getPendingQueueCount(); }`, and `dispose()` (`unsubscribeSessionHook`, `disposeAbortController.abort`, `taskRunner.dispose()`, `companionSupervisor.dispose()`).
  - Preserve 100% source-level compatibility for all existing public methods, constructor option fields (`AddonHostServiceOptions`), and re-exported types/constants (`AddonDocType`, `SyncCatalogResult`, `ListCatalogResult`, `GameAddonCompatibilityEntry`, `AddonInstallProgressEvent`, `EnqueueAddonTaskParams`, `GameVariantProfile`, `MIGRATED_AUTO_INSTALL_ALLOWLIST`, `MAX_RECOVERY_CONCURRENCY`, `MAX_AUTO_UPDATE_CONCURRENCY`, `MAX_ADDON_DOC_BYTES`, `normalizeGameDirPath`) by re-exporting all six coordinator DTO types directly from `@yumeshelf/addons` (rather than retaining duplicate local declarations) for [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts), [`src/main/ipc/controllers/addons.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), [`src/main/ipc/types.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/types.ts), and [`src/main/window/app-lifecycle.ts`](file:///d:/Projects/YumeShelf/src/main/window/app-lifecycle.ts).
- [ ] 2. **Host & IPC Regression Parity Verification**:
  - **Files:** **[MODIFY]** [`src/main/addons/addon-host-service.test.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts)
  - Update the `addon-3` auto-update failure warning assertion (`src/main/addons/addon-host-service.test.ts:1137-1138`) to assert `expect(loggerWarnSpy.mock.calls.some((call) => JSON.stringify(call).includes('addon-3'))).toBe(true)` alongside `expect(warnSpy).not.toHaveBeenCalled()` (verifying zero ambient `console.warn` leakage from `@yumeshelf/addons`, consistent with `registry.offlineFallback` at line 1149).
  - Update the private-field queue cleanup assertion at `src/main/addons/addon-host-service.test.ts:863` from `expect((service as any).addonQueues.size).toBe(0);` to `expect(service.getPendingAddonQueueCount()).toBe(0);`.
  - Refactor the three tests in `describe('AddonHostService.processPendingMigratedAddons')` (`src/main/addons/addon-host-service.test.ts:2909-3053`) to inject external boundary stubs (`registryClient` and `installer`, already accepted by `AddonHostServiceOptions`) and schema-validated manifests via `parseAddonManifest(...)` instead of spying on `harness.service.listCatalog` / `harness.service.install` and casting `{ id: '...' } as any`:
    - Test 1 (`installs only allowlisted pending add-ons...`, lines 2910–2954): pass a `registryClient` stub whose `fetchRegistry` resolves valid `parseAddonManifest(...)` manifests for `'background-chromium'`, `'xunity-autotranslator'`, and `'background-win32'`, and an `installer` stub whose `install` spy records `manifest.id` and returns a valid `InstalledAddonRecord`; assert `installer.install` was called twice (for `'background-chromium'` and `'xunity-autotranslator'`, never `'background-win32'`) and `clearPendingMigratedAddon` cleared only those two IDs.
    - Test 2 (`clears already-installed pending add-ons without calling listCatalog`, lines 2956–2990): replace `vi.spyOn(harness.service, 'listCatalog')` with injected `registryClient` (`fetchRegistry: vi.fn(...)`, `loadCache: vi.fn(...)`) and assert `expect(registryClient.fetchRegistry).not.toHaveBeenCalled()` and `expect(registryClient.loadCache).not.toHaveBeenCalled()`.
    - Test 3 (`logs sanitized warning and keeps pending IDs when catalog sync or install fails`, lines 2992–3052): for sub-case 1, inject `registryClient` with `fetchRegistry` rejecting `new Error('Network offline')` and `loadCache` resolving `null`; for sub-case 2, resolve valid `parseAddonManifest(...)` manifests for `'background-chromium'` and `'xunity-autotranslator'` while `installer.install` rejects once with `new Error('Download timeout')` and resolves once with a valid `InstalledAddonRecord`.
  - Update the three `warnSpy` assertions in `src/main/addons/addon-host-service.test.ts` at lines `2789`, `3019`, and `3043` from top-level `errorChain: expect.arrayContaining([...])` to the `createSanitizedAddonLogger` output shape produced by passing raw `error: err` in `safeLog` metadata thunks:
  ```ts
  error: expect.objectContaining({
    causeChain: expect.arrayContaining([
      expect.objectContaining({
        message: expect.stringContaining('...'),
      }),
    ]),
  }),
  ```
    preserving the `<USER_DIR>` path-sanitization assertion at line `2791` (`'PE header unreadable at <USER_DIR>'`) and error-message assertions at lines `3020` (`'Network offline'`) and `3044` (`'Download timeout'`).
  - Add a targeted unit test in `src/main/addons/addon-host-service.test.ts` asserting that `service.uninstall()` resolves and emits the sanitized warning via the injected `logger.warn` when `credentialVault.clearAddonCredentials` rejects with `new Error('FUTURE_SCHEMA_VERSION')`, and rethrows when `clearAddonCredentials` rejects with any other error.
  - Verify all existing tests in `addon-host-service.test.ts`, `addon-credential-vault.test.ts`, `addons.controller.test.ts`, and `app-lifecycle.test.ts` pass without weakening or deleting any regression assertions.

## Acceptance Criteria
- [ ] [`src/main/addons/addon-host-service.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts) delegates doc fetching, catalog/install/import/uninstall/auto-update orchestration, session/companion/task/recovery orchestration, and `resolveDefaultAddonDataDir` to `@yumeshelf/addons` with zero duplicated domain logic, exposes `public getPendingAddonQueueCount(): number`, and translates `FUTURE_SCHEMA_VERSION` in its `IAddonCredentialClearPort` adapter.
- [ ] All existing IPC channels, DTO shapes, error codes, and `AddonHostService` public method signatures remain unchanged.
- [ ] All `@yumeshelf/addons` tests, main-process add-on & lifecycle tests (including refactored boundary-DI `processPendingMigratedAddons` tests with `parseAddonManifest(...)`, `service.getPendingAddonQueueCount()` at line 863, `error.causeChain` log-sanitization assertions at lines 2789/3019/3043, the `FUTURE_SCHEMA_VERSION` uninstall translation test, and zero-`console.warn` assertion), `compile:main`, and root `typecheck` pass.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/addons test && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts src/main/addons/addon-credential-vault.test.ts src/main/ipc/controllers/addons.controller.test.ts src/main/window/app-lifecycle.test.ts`.

## Verification Command
```bash
pnpm --filter @yumeshelf/addons test && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts src/main/addons/addon-credential-vault.test.ts src/main/ipc/controllers/addons.controller.test.ts src/main/window/app-lifecycle.test.ts
```
