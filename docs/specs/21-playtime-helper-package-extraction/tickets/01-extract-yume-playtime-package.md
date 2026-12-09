# 01 - Extract Headless `@yumeshelf/playtime` Package & Rust Helper Ownership

## Epic
PRD: `playtime-helper` Workspace Package Extraction (Epic 21)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` + `04.2-addon-host-and-ui` lands and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Scaffold `packages/yume-playtime` (`@yumeshelf/playtime`)**:
  - **Target Area / Seam:** `packages/yume-playtime/` workspace & `packages/README.md` (TBD post-!REC)
  - Move headless journal contracts, session aggregation, helper path resolution, process supervision, and lifecycle hook orchestration out of `src/main/playtime-session-manager*` into `@yumeshelf/playtime` with zero Electron imports.
- [ ] 2. **Co-locate Rust Crate & Headless Test Suite**:
  - **Target Area / Seam:** `packages/yume-playtime/native/` (replaces `native/playtime-helper/`) & `packages/yume-playtime/tests/` (TBD post-!REC)
  - Relocate the Rust `playtime-helper` crate cleanly into the package boundary (preserving `Cargo.toml`, `Cargo.lock`, and all existing Rust tests) and port headless TS tests.

## Acceptance Criteria
- [ ] `@yumeshelf/playtime` builds cleanly with zero Electron imports and passes both Cargo tests and headless Vitest/Node tests.
- [ ] All Epic 16 journal schema and single-writer durability invariants remain unchanged.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/playtime test && cargo test` (exact paths finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/playtime test && cargo test
```
