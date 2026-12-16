# 01 — Extract `SentRequestsStore` to `@yumeshelf/addons`

## Epic
PRD: Add-on Host Headless Extraction

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Headless `SentRequestsStore` in `@yumeshelf/addons`**:
  - **Target Area / Seam:** `packages/yume-addons` persistence module and package entrypoint (TBD post-`!REC`).
  - Replace `src/main/addons/sent-requests-store.ts` with an Electron-free `SentRequestsStore` implementation backed by `IAddonFileSystem`, preserving exact JSON schema, deduplication, atomic write behavior, and error handling.
- [ ] 2. **Decommission Main-Process Duplicate & Wire Adapter**:
  - **Target Area / Seam:** `src/main/addons` and `src/main/ipc/controllers` add-on request wiring (TBD post-`!REC`).
  - Remove `src/main/addons/sent-requests-store.ts` and switch Electron main/IPC callers to import `SentRequestsStore` from `@yumeshelf/addons`, keeping OS user-data path resolution in `src/main/`.
- [ ] 3. **In-Memory & Export Smoke Tests**:
  - **Target Area / Seam:** `packages/yume-addons/tests` and main-process IPC controller tests (TBD post-`!REC`).
  - Add in-memory unit tests covering load, save, deduplication, corrupt-file recovery, and cross-platform path handling, plus ESM/CJS export smoke coverage.

## Acceptance Criteria
- [ ] `SentRequestsStore` resides in `@yumeshelf/addons` with zero Electron imports and runs against `IAddonFileSystem`.
- [ ] `src/main/addons/sent-requests-store.ts` is removed with 1-to-1 capability parity preserved for all existing callers.
- [ ] All `@yumeshelf/addons` unit tests, export smoke tests, main-process controller tests, and typechecks pass.
- [ ] Execute automated verification command: package test suite, typecheck, and add-on IPC controller tests (concrete command finalized post-`!REC`).

## Verification Command
```bash
# Finalized post-!REC: run @yumeshelf/addons tests, root typecheck/compile:main, and addons.controller tests
```
