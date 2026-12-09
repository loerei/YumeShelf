# 05 - Main Process Addon Host Adapter, Guarded Auto-Update & IPC Controller

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
- `02` - SSRF Validator, Remote Registry, Installed Index & Hardened Archive Installer
- `03` - Shim Mirroring, Collision Guard, Companion Supervisor & Crash Recovery
- `04` - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Thin Electron Addon Host Service & Guarded Auto-Update**:
  - **Files:** **[NEW]** [addon-host.service.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host.service.ts), **[MODIFY]** [main.ts](file:///d:/Projects/YumeShelf/src/main.ts)
  - Instantiate `@yumeshelf/addons` (`AddonRegistry`, `InstalledAddonStore`, `AddonInstaller`, `LocalArchiveImporter`, `AddonLifecycleEngine`, `CompanionSupervisor`) bound to `path.join(app.getPath('userData'), 'addons')` and `app.getVersion()`.
  - Wire lifecycle hooks into `PlaytimeSessionManager`, invoke startup `recoverCrashedSessions()` on `app.whenReady()`, and call `dispose()` on `app.on('before-quit')`.
  - On uninstall: block if any active game session is using the add-on; otherwise uninstall and call `libraryState.pruneAddonFromAllGames(addonId)`.
  - On registry sync: run guarded `autoUpdate` for installed add-ons with `autoUpdate: true` ONLY when `minAppVersion <= app.getVersion()`, SHA-256 verifies, and no active game session uses that add-on.
  - Provide safe `readAddonDocs(addonId)` reading bundled `README.md` / `CHANGELOG.md` (or fetching `readmeUrl`/`changelogUrl` via `SSRFValidator`).
- [ ] 2. **IPC Controller & Preload Bridge**:
  - **Files:** **[NEW]** [addons.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), **[MODIFY]** [register.ts](file:///d:/Projects/YumeShelf/src/main/ipc/register.ts), **[MODIFY]** [preload.js](file:///d:/Projects/YumeShelf/src/preload.js)
  - Expose validated IPC channels: `addons:get-catalog`, `addons:get-installed`, `addons:install`, `addons:import-local`, `addons:uninstall`, `addons:set-pin`, `addons:set-auto-update`, `addons:set-game-addon`, `addons:get-docs`, and `addons:install-progress` event stream.
- [ ] 3. **IPC & Host Adapter Test Suite**:
  - **Files:** **[NEW]** [addons.controller.test.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts)
  - Verify IPC payload validation, active-game lock on uninstall/toggle, `pruneAddonFromAllGames` on uninstall, guarded `autoUpdate` skip when active or incompatible, and startup crash recovery invocation.

## Acceptance Criteria
- [ ] `src/main/addons/addon-host.service.ts` remains a thin host adapter with all domain logic delegated to `@yumeshelf/addons`.
- [ ] Uninstall prunes orphaned game references, and `autoUpdate` never mutates an add-on in use by an active game or incompatible with `app.getVersion()`.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node`.

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node
```
