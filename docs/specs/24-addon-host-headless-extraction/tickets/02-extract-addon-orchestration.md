# 02 — Extract Headless Add-on Orchestration to `@yumeshelf/addons`

## Epic
PRD: Add-on Host Headless Extraction

## Status
planned

## Blocked by
None — can start immediately (parallel with `01`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Cohesive Headless Orchestration Modules in `@yumeshelf/addons`**:
  - **Target Area / Seam:** `packages/yume-addons` orchestration/coordinator modules and package entrypoint (TBD post-`!REC`).
  - Extract Electron-free orchestration logic currently living in `src/main/addons/addon-host-service.ts` into cohesive headless modules in `@yumeshelf/addons`, including:
    - Local archive import probing, validation, and installation coordination (incorporating Epic 23 `ZipExtractor.readEntryBuffer` / configurable cap seams).
    - Task variant resolution, template interpolation wiring, and task enqueue coordination.
    - Guarded auto-update evaluation and upgrade orchestration (preserving Epic 23 `externalExecutablePath` and `addon-data/` invariants).
    - Game-session companion/shim lifecycle orchestration and external-executable resolution.
  - Inject all host-specific dependencies through narrow interfaces/callbacks (filesystem, credential secret lookup, event emission, clock/platform).
- [ ] 2. **Headless Unit & Export Smoke Tests**:
  - **Target Area / Seam:** `packages/yume-addons/tests` (TBD post-`!REC`).
  - Add in-memory behavioral tests covering each extracted coordinator across Windows, Linux, and macOS `targetPlatform` values, plus ESM/CJS export smoke coverage.

## Acceptance Criteria
- [ ] All extracted orchestration modules live in `@yumeshelf/addons` with zero Electron imports and zero direct host filesystem calls.
- [ ] Module boundaries group cohesive responsibilities rather than mirroring a single monolithic host class.
- [ ] All `@yumeshelf/addons` unit tests, export smoke tests, and workspace builds/typechecks pass.
- [ ] Execute automated verification command: package test suite and workspace typecheck (concrete command finalized post-`!REC`).

## Verification Command
```bash
# Finalized post-!REC: run @yumeshelf/addons tests, dual ESM/CJS build, and root typecheck
```
