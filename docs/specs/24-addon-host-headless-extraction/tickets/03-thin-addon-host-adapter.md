# 03 — Cut Over `AddonHostService` to Thin Electron Adapter

## Epic
PRD: Add-on Host Headless Extraction

## Status
planned

## Blocked by
- `01` — Extract `SentRequestsStore` to `@yumeshelf/addons`
- `02` — Extract Headless Add-on Orchestration to `@yumeshelf/addons`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Thin `AddonHostService` Electron Adapter**:
  - **Target Area / Seam:** `src/main/addons/addon-host-service.ts` and `src/main.ts` bootstrap wiring (TBD post-`!REC`).
  - Replace inline domain orchestration in `AddonHostService` with delegation to the headless coordinators extracted in Ticket `02`, retaining only thin Electron host responsibilities (OS/app paths via `app.getPath`, `BrowserWindow` event broadcasts, `AddonCredentialVault` / `safeStorage` bridge, and IPC-facing facade methods).
  - Preserve 100% of existing public method contracts, IPC payloads, error codes, and lifecycle hook semantics.
- [ ] 2. **End-to-End Host & IPC Regression Verification**:
  - **Target Area / Seam:** `src/main/addons/addon-host-service.test.ts`, `src/main/ipc/controllers/addons.controller.test.ts`, and add-on session hook tests (TBD post-`!REC`).
  - Update test mocks only where internal construction seams changed while keeping all behavioral assertions and regression scenarios intact.

## Acceptance Criteria
- [ ] `src/main/addons/addon-host-service.ts` contains only thin Electron host adapter wiring with zero duplicated domain orchestration.
- [ ] All existing IPC channels, DTO contracts, and renderer behaviors remain unchanged.
- [ ] All `@yumeshelf/addons` tests, main-process add-on tests, `compile:main`, and root `typecheck` pass.
- [ ] Execute automated verification command: full add-on package + main-process test suites, `typecheck`, and `compile:main` (concrete command finalized post-`!REC`).

## Verification Command
```bash
# Finalized post-!REC: run @yumeshelf/addons test, root typecheck, compile:main, and src/main addon test suites
```
