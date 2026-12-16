# PRD: `playtime-helper` Workspace Package Extraction (Epic 21)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `cebb13ab5ae84642c0fab3e2481bca23fc137bd2`
- **Upstream Prerequisite:** `04.1-addon-core-package`, `04.2-addon-host-and-ui`, `19-addon-background-chromium-and-cleanup`, `20-addon-background-win32-hook`

## Problem Statement

Playtime supervision is split across `native/playtime-helper/` (Rust crate), `src/main/playtime-helper-paths.ts`, `src/main/playtime-session-manager.ts` (596 lines), and `src/main/playtime-session-manager/{journal.ts,injector.ts}`. Keeping headless journal schema contracts, session aggregation, process liveness/spawn orchestration, and lifecycle hook sequencing inside `src/main/` violates the `packages/*` vs. thin Electron adapter boundary in `AGENTS.md`, couples playtime orchestration directly to Electron (`app`, `BrowserWindow`), `src/main/core/shared-io.ts`, `src/main/library-state/scanner.ts`, and `src/shared/path-sanitizer.ts`, and leaves `injector.ts` as a stale filename after Epic 19 (`561165a`) removed the legacy DLL injector.

## Solution

1. **Headless Workspace Package (`packages/yume-playtime`, `@yumeshelf/playtime`) inside the YumeShelf Monorepo:** Extract all Electron-free TypeScript journal contracts, atomic journal I/O, serialized session queue, session state aggregation, helper path resolution, helper process supervision, and session lifecycle hook orchestration into `@yumeshelf/playtime` with zero Electron imports and zero third-party runtime dependencies.
2. **Co-located Rust Helper Crate (`packages/yume-playtime/native/`):** Relocate `native/playtime-helper/` (`Cargo.toml`, `Cargo.lock`, `src/`) into `packages/yume-playtime/native/` atomically alongside build scripts, `electron-builder` `extraResources.from`, `.gitignore`, and CI workflows while preserving the packaged runtime `extraResources.to` path (`native/playtime-helper/playtime-helper[.exe]`).
3. **Thin Electron Host Adapters (`src/main/`):** Reduce `src/main/playtime-session-manager.ts` and `src/main/playtime-helper-paths.ts` to thin host adapters that preserve their exact exported TypeScript signatures and runtime behavior while delegating all headless logic to `@yumeshelf/playtime`, injecting Electron `app.getPath('userData')`, `BrowserWindow` event broadcasts, `libraryState.finalizeTrackedSession`, and path-sanitized logging (`sanitizeUserPaths`, `extractSanitizedCauseChain`).

## User Stories

1. As a maintainer, I want `playtime-helper` and its TypeScript journal/supervision orchestration isolated in `packages/yume-playtime` (`@yumeshelf/playtime`) so that `src/main/` stays strictly thin and playtime contracts are independently testable without Electron.
2. As a player, I want playtime tracking, crash recovery, add-on lifecycle hooks, and Epic 16 session durability to behave identically after extraction with zero lost playtime.

## Implementation Decisions

- **Monorepo Ownership:** Keep `packages/yume-playtime` inside the `YumeShelf` workspace (`pnpm-workspace.yaml` already matches `packages/*`) and register it in `packages/README.md`, root `package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `tsconfig.main.json`, `vitest.config.ts`, and `vite.config.ts` (including `ban-engine-runtime-in-renderer`) following the `@yumeshelf/addons` pattern (`tsup` dual ESM/CJS + `tsc --emitDeclarationOnly` with `"composite": true`, `"sideEffects": false`, explicit `"exports"` with `"types"` first, `"files": ["dist"]`).
- **Zero External Runtime Dependencies:** `@yumeshelf/playtime` uses only Node.js built-ins (`node:fs`, `node:fs/promises`, `node:path`, `node:crypto`, `node:child_process`). Include minimal self-contained `writeAtomicJson`, `createSerializedQueue`, and `isSafeRecordKey` inside `packages/yume-playtime/src/internal-io.ts` rather than importing back into `src/main/`.
- **Explicit Named Exports & Pluggable Host Seams:** Export only intentional public symbols from `packages/yume-playtime/src/index.ts` (no `export *`). Decouple from Electron and global console sinks:
  - Replace `app.getPath('userData')` with explicit `sessionsDir`, `dbFilePath`, `helperLogPath`, and `resolveHelperPath: () => string`.
  - Replace `BrowserWindow` broadcasts with optional `onGameStopped?: (payload: { gameKey: string }) => void` and `onPlaytimeUpdated?: (payload: { gameKey: string; accruedMs: number }) => void` callbacks.
  - Replace `libraryState` coupling with explicit `finalizeSession` callback returning `{ committed?: boolean; alreadyCommitted?: boolean; reason?: string } | null | undefined`.
  - Replace direct `console.log`/`console.error` calls with an optional `logger?: PlaytimeLogger` (`{ info?(message: string): void; error?(message: string, meta?: PlaytimeErrorLogMeta): void }` where `PlaytimeErrorLogMeta` carries typed `error?: unknown`, `gameKey?: string`, `sessionId?: string`, `filePath?: string`, `reason?: string`, and `phase?: 'launch-rollback' | 'session-terminated'`) defaulting to a no-op logger so the Electron adapter injects `[PLAYTIME][SESSIONS]` formatting with `sanitizeUserPaths` and `extractSanitizedCauseChain`.
- **Structural Compatibility with `ResolvedLaunchParameters`:** Define `PlaytimeLaunchParameters` in `@yumeshelf/playtime` matching `src/main/game-runner/types.ts` (`command`, `args`, `cwd`, `env`, `runnerMode: string`, `targetPlatform: 'windows' | 'linux'`) and parameterize `SessionLaunchHookContext<TLaunchParams extends PlaytimeLaunchParameters = PlaytimeLaunchParameters>`, `SessionLifecycleHook<TLaunchParams>`, and `createHeadlessPlaytimeSessionManager<TLaunchParams>` so `src/main/playtime-session-manager.ts` and `src/main/addons/addon-host-service.ts` remain drop-in compatible without internal casts.
- **Durability & Packaging Invariants:** Preserve `SESSION_SCHEMA_VERSION = 1`, `playtime-sessions/` journal schema, `unmatched/` quarantine behavior, `EBUSY`/`EPERM`/`EACCES` retry semantics, LIFO rollback/termination hook ordering outside `sessionQueue`, and packaged `extraResources.to` (`native/playtime-helper/playtime-helper[.exe]`).
- **Expand-Cutover Ticket Slicing:** Ticket `01` creates and tests the complete headless TS package without breaking existing `src/main/` or `native/playtime-helper/` paths; Ticket `02` atomically cuts over `src/main/` adapters, relocates the Rust crate to `packages/yume-playtime/native/`, and updates all packaging scripts, CI workflows, and tests.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Relocates headless playtime orchestration from `src/main/playtime-session-manager/{journal.ts,injector.ts}` and `src/main/playtime-session-manager.ts` into `packages/yume-playtime/` (`@yumeshelf/playtime`), deleting the legacy `journal.ts` and `injector.ts` submodules under `src/main/playtime-session-manager/`.
- **`INTENTIONALLY_CHANGED`**: Relocates the Rust `playtime-helper` crate source directory from `native/playtime-helper/` to `packages/yume-playtime/native/` (updating build scripts, `extraResources.from`, `.gitignore`, CI `rust-cache`/`cargo test` paths, and packaging tests while keeping packaged `extraResources.to` unchanged at `native/playtime-helper/playtime-helper[.exe]`).

## Testing Decisions

- **Headless Package Tests (`packages/yume-playtime/tests/`):** Run via `node --experimental-strip-types --test tests/**/*.test.ts` (matching `@yumeshelf/addons`), covering journal normalization/staleness/retry, helper path resolution across `win32`/`linux`/`darwin`, session lifecycle hooks (FIFO `onBeforeLaunch`, LIFO rollback/termination, `isGameActive`, prototype-pollution filtering), recovery/quarantine, and zero-console-output default logger behavior.
- **Electron Adapter & Packaging Parity:** Keep `src/main/playtime-session-manager/addon-session-hooks.test.ts` (Vitest), `tests/game-runner.test.js`, `tests/playtime-session-manager.test.js`, `tests/playtime-helper-paths.test.js`, `tests/linux-packaging.test.js`, `tests/macos-packaging.test.js`, `tests/release-artifacts.test.js`, `cargo test --manifest-path packages/yume-playtime/native/Cargo.toml`, `ensure:playtime-helper`, and `verify:deps` passing across Windows, Linux, and macOS CI.

## Out of Scope

- Publishing `@yumeshelf/playtime` to a separate GitHub repository or public npm registry.
- Changing the Epic 16 journal schema, Rust `playtime-helper` CLI flags, or single-writer commit protocol.
- Refactoring `src/main/core/shared-io.ts` or `src/shared/path-sanitizer.ts` for other `src/main/` consumers.

## Tickets

- `01` - Extract Headless `@yumeshelf/playtime` TypeScript Package (`tickets/01-extract-yume-playtime-package.md`)
- `02` - Thin Electron Adapter Cutover, Rust Crate Relocation & Packaging/CI Parity (`tickets/02-electron-adapter-and-packaging-parity.md`)
