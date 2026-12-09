# 02 - Thin Electron Adapter Cutover & Packaging/CI Parity

## Epic
PRD: `playtime-helper` Workspace Package Extraction (Epic 21)

## Status
planned

## Blocked by
- `01` - Extract Headless `@yumeshelf/playtime` Package & Rust Helper Ownership

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Cut Over `src/main/playtime-session-manager.ts` to Thin Adapter**:
  - **Target Area / Seam:** `src/main/playtime-session-manager.ts` & `src/main/playtime-helper-paths.ts` (TBD post-!REC)
  - Delegate all session orchestration and journal logic to `@yumeshelf/playtime`, keeping only Electron `app.getPath('userData')`, `BrowserWindow` broadcasts, and `libraryState` integration in `src/main/`.
- [ ] 2. **Update Build Scripts, `extraResources` & CI Workflows**:
  - **Target Area / Seam:** `scripts/ensure-playtime-helper*.js`, `package.json`, `.github/workflows/` (TBD post-!REC)
  - Update Rust binary build/ensure scripts and `electron-builder` `extraResources` paths across Windows, Linux, and macOS universal builds.

## Acceptance Criteria
- [ ] `tests/playtime-session-manager.test.js` and full multi-OS CI test suite pass with zero behavioral regressions.
- [ ] `ensure:playtime-helper` and `verify:deps` resolve the packaged binary cleanly.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run verify:deps` (exact commands finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run verify:deps
```
