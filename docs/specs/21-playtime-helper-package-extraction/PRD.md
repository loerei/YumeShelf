# PRD: `playtime-helper` Workspace Package Extraction (Epic 21)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `d5215e5`
- **Upstream Prerequisite:** `04.1-addon-core-package` + `04.2-addon-host-and-ui`

## Problem Statement

Playtime supervision logic is split across `native/playtime-helper/` (Rust crate), `src/main/playtime-helper-paths.ts`, `src/main/playtime-session-manager.ts`, and `src/main/playtime-session-manager/{journal.ts,injector.ts}`. Keeping headless journal schema contracts, session aggregation, and Rust binary path/spawn orchestration inside `src/main/` violates the `packages/*` vs. thin Electron adapter boundary in `AGENTS.md` and makes the playtime subsystem harder to test or reuse cleanly.

## Solution

1. **Dedicated Workspace Package (`packages/yume-playtime`, `@yumeshelf/playtime`) inside the YumeShelf Monorepo:** Consolidate the Rust `playtime-helper` crate (either co-located under `packages/yume-playtime/native/` or bound cleanly to the package) together with headless TypeScript journal contracts, session state aggregation, process supervision, and lifecycle hook orchestration (zero Electron imports).
2. **Thin Electron Host Adapter (`src/main/`):** Reduce `src/main/playtime-session-manager.ts` to a thin host adapter injecting Electron `userData` paths, `BrowserWindow` event forwarding, and `libraryState` commits into `@yumeshelf/playtime`.
3. **Packaging & CI Parity:** Update `scripts/ensure-playtime-helper*.js`, `package.json` `extraResources`, and CI workflows so Windows, Linux, and macOS universal builds produce identical runtime binaries and zero regressions.

## User Stories

1. As a maintainer, I want `playtime-helper` and its TypeScript journal/supervision orchestration isolated in `packages/yume-playtime` so that `src/main/` stays strictly thin and playtime contracts are independently testable.
2. As a player, I want playtime tracking, crash recovery, and session durability (Epic 16) to behave identically after extraction with zero lost playtime.

## Implementation Decisions

- Keep `packages/yume-playtime` inside the `YumeShelf` monorepo (avoiding cross-repo version churn with the Electron host and `04.1` session lifecycle hooks).
- Preserve `SESSION_SCHEMA_VERSION`, `playtime-sessions/` journal format, `playtime-helper.log` rotation, and single-writer durability guarantees from Epic 16.
- Update `packages/README.md` with `@yumeshelf/playtime` ownership and subpath boundaries.

## Upstream Assumptions

- `04.1-addon-core-package` + `04.2-addon-host-and-ui` has stabilized the `registerSessionLifecycleHook` and `isGameActive` interfaces on `PlaytimeSessionManager`.
- `19-addon-background-chromium-and-cleanup` has removed or decoupled `injectRunInBackgroundDll` from `src/main/playtime-session-manager/injector.ts` (or `21` drops the dead hook during extraction).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Relocates headless playtime orchestration and Rust helper ownership from `src/main/` + `native/playtime-helper/` into `packages/yume-playtime/` (`@yumeshelf/playtime`).

## Testing Decisions

- Headless TypeScript unit tests in `packages/yume-playtime/tests/` + existing Rust `cargo test` suite + existing `tests/playtime-session-manager.test.js` parity.
- Packaging verification (`ensure:playtime-helper`, `verify:deps`) across Windows, Linux, and macOS CI.

## Out of Scope

- Publishing `@yumeshelf/playtime` to a separate GitHub repository or public npm registry.
- Changing the Epic 16 journal schema or single-writer commit protocol.

## Tickets

- `01` - Extract Headless `@yumeshelf/playtime` Package & Rust Helper Ownership (`tickets/01-extract-yume-playtime-package.md`)
- `02` - Thin Electron Adapter Cutover & Packaging/CI Parity (`tickets/02-electron-adapter-and-packaging-parity.md`)
