# 02 - Main Process Add-on Host Adapter, Guarded Auto-Update & IPC Controller

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
- `01` - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Thin Electron Add-on Host Service & Guarded Auto-Update**:
  - **Target Area / Seam:** `src/main/addons/` host service and `src/main/main.ts` app lifecycle bootstrap (TBD post-!REC)
  - Bind `@yumeshelf/addons` services to `userData/addons` and `app.getVersion()`, wire `PlaytimeSessionManager` hooks, run startup crash recovery on `app.whenReady()`, and dispose active supervisors on `before-quit`.
  - Block uninstall/toggle while an active game session uses the add-on; on uninstall, prune orphaned game references.
  - On registry sync, execute guarded `autoUpdate` only when `autoUpdate: true`, `minAppVersion <= app.getVersion()`, SHA-256 passes, and no active game uses the add-on.
  - Expose safe doc loading (`README.md` / `CHANGELOG.md` from bundle or SSRF-validated remote URLs).
- [ ] 2. **Validated IPC Controller & Preload Bridge**:
  - **Target Area / Seam:** `src/main/ipc/controllers/` + `src/main/ipc/register.ts` + `src/preload.js` (TBD post-!REC)
  - Expose validated IPC channels for catalog, installed index, install/import/uninstall, global pin, `autoUpdate`, per-game config, docs, install progress events, and local `sent-requests.json` persistence (`list`, `create` + `shell.openExternal` for pre-filled `https://github.com/yumeshelf/addon-registry/issues/new?labels=addon-request&title=...&body=...`, `updateIssueUrl`, `delete`, with strict `https:`/`http:` URL validation).

## Acceptance Criteria
- [ ] `src/main/addons/` stays a thin host adapter delegating all domain logic to `@yumeshelf/addons`.
- [ ] Uninstall prunes orphaned game references, active games lock conflicting mutations, and guarded `autoUpdate` skips active or incompatible add-ons.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node
```
