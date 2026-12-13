# PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `d65c96bb17091f5d7e66edff18b2c9258e84b6ae`
- **Upstream Prerequisite:** `04.1-addon-core-package`, `04.2-addon-host-and-ui`

## Problem Statement

Epics 04.1 and 04.2 establish launch-bound add-ons (`launch-args`, `shim`, `companion`, `composite`), `AddonHostService` persistence, and the Prism-like `AddonsManagerModal` UI, but batch CLI tools (such as RPG Maker pre-translators, asset extractors, or patchers) require queued background execution with streaming progress, cross-platform process-tree cancellation, bidirectional mutual exclusion with active game sessions, and encrypted per-addon credential storage (BYOK API keys, tokens) that never leaks secrets into CLI arguments, disk plaintext, logs, or IPC payloads.

## Solution

1. **Task Queue Execution Engine (`strategy: 'task'`):** Extend `@yumeshelf/addons` with `strategy: 'task'`, `AddonActionSpec`, safe `shell: false` argument interpolation (built-ins > action inputs > addon settings; secrets strictly forbidden in argv), line-buffered `stdout` progress parsing (`json-stream`, `percent`, `regex`), a single-active FIFO `TaskRunnerService`, cross-platform process-tree cancellation (`taskkill /T /F` on Windows; `-pid` `SIGTERM` -> `SIGKILL` on POSIX), `before-quit` teardown via `AddonHostService.dispose()`, and bidirectional mutual exclusion with `PlaytimeSessionManager.isGameActive(gameKey)` and `onBeforeLaunch`.
2. **Generalized Add-on Credential Vault (`AddonCredentialVault`):** Build a multi-tenant encrypted credential store (`userData/credentials.enc`) reusing the `SafeStorageLike` + atomic temp-write/quarantine architecture of `TranslationSecretStore` (Epic 17) with `0o600` file permissions and `session-memory` fallback when OS keychain encryption is unavailable. Expose only boolean `configured` status over IPC, inject decrypted secrets exclusively via declared environment variables (`envVar` or `YUMESHELF_CREDENTIAL_<KEY>`) for both `task` and `companion` child processes, and scrub active secret values to `[REDACTED]` in task logs and IPC broadcasts.
3. **Floating Task Drawer & Play-Button Conflict Guard:** Mount a non-blocking bottom-right `FloatingTaskDrawer` in `App.tsx` that hydrates active/queued/recent tasks on mount, streams throttled progress updates, and supports cancellation. Guard game launches in `useLibraryActions` / `GameCard` when a file-mutating task (`mutatesGameFiles !== false`) is active or queued for that `gameKey`.
4. **Task Action Triggers, Input Popover & Credential Settings UI:** Integrate per-addon credentials directly into `AddonDetailView`'s `Settings` tab (`AddonCredentialsSection`, alongside `AddonSettingsForm`) with missing-credential redirect when a task requires unconfigured secrets. Surface `strategy: 'task'` action triggers in `AddonsGameTab` and inside `GameCardAddonsSubmenu`'s existing `Pinned Add-ons >>` menu (when pinned), opening a dynamic `inputSchema` modal (`AddonTaskInputModal`) when an action declares parameters.

## User Stories

1. As a player, I want to trigger batch add-on actions (e.g. Pre-Translate, Revert) from `AddonsManagerModal` (`<Game>` tab) or `Pinned Add-ons >>` on a Game Card so that long-running CLI tools run cleanly in the background.
2. As a player, I want a non-blocking Floating Task Drawer with progress percentage, current step, queue visibility, and a Cancel button so that I can keep browsing while tasks run.
3. As a player, I want game launches and file-mutating tasks to block each other with a clear conflict message so that concurrent writes never corrupt game files.
4. As a player, I want to configure per-addon API keys or tokens inside the add-on's `Settings` tab without exposing secrets in logs, disk plaintext, or process command lines.

## Implementation Decisions

- **Headless vs. Host Boundary (`AGENTS.md`):**
  - Headless manifest parsing (`strategy: 'task'`, `actions[]`, `credentialsSchema[]`), parameter interpolation, line-buffered stream parsing, secret value redactor, and FIFO `TaskRunnerService` live in `packages/yume-addons/src/`.
  - Thin Electron host adapters (`AddonCredentialVault` wrapping Electron `safeStorage`, `AddonHostService` task/vault integration, `AddonsIpcController` channels, `preload.ts` bindings) live in `src/main/addons/`, `src/main/ipc/controllers/`, and `src/preload.ts`.
- **Cross-Platform Process-Tree Teardown:**
  - `TaskRunnerService` accepts injectable `spawnFn`, `killTreeFn`, `targetPlatform` (`= process.platform`), and `gracefulShutdownTimeoutMs` (`= 5000`).
  - Default POSIX path spawns with `detached: true` and signals `-pid` (`SIGTERM`, then `SIGKILL` after grace timeout). Default Windows path uses `taskkill /PID <pid> /T /F` (with `shell: false`, `windowsHide: true`, fallback to `process.kill(pid, 'SIGKILL')`).
- **Mutual Exclusion Rule:**
  - Every `AddonActionSpec` defaults to `mutatesGameFiles: true` (opt-out `mutatesGameFiles: false` for read-only tasks).
  - `AddonHostService.enqueueTask()` rejects with `TASK_GAME_ACTIVE_CONFLICT` when `mutatesGameFiles !== false` and `playtimeSessionManager.isGameActive(gameKey)` is true.
  - `AddonHostService`'s `onBeforeLaunch` hook rejects with `GAME_LAUNCH_TASK_CONFLICT` when any active or queued mutating task targets `gameKey`.
- **Credential Injection Scope:**
  - `AddonHostService` injects decrypted addon credentials via env vars into both `TaskRunnerService` spawns and `CompanionSupervisor.launch()` requests (never into CLI arguments, never logged, never returned over IPC).
- **UI Alignment with Epic 04.2:**
  - Credentials live inside `AddonDetailView` -> `Settings` tab (`AddonCredentialsSection`), not a separate standalone modal.
  - `GameCardAddonsSubmenu` preserves its 2-entry structure (`Manage Add-ons` and `Pinned Add-ons >>`); pinned `strategy: 'task'` add-ons render their declared action triggers inside `Pinned Add-ons >>`.
  - Standalone batch tools (such as `yumeshelf/addon-rpgm-pre-translator`) live in separate GitHub Organization repositories consuming this manifest contract.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Extends `@yumeshelf/addons` manifest schema (`AddonStrategy` adds `'task'`; `AddonManifestBase` adds optional `credentialsSchema`; `'task'` variant adds `actions[]`).
  - Adds task runner and credential vault IPC channels to `AddonsIpcController`, `src/preload.ts`, and `src/shared/types/ipc.d.ts`.
  - Mounts `FloatingTaskDrawer` overlay in `App.tsx` and adds a task-conflict launch guard in `useLibraryActions.ts` / `GameCard.tsx`.
  - Adds `AddonCredentialsSection` inside `AddonDetailView.tsx`'s `Settings` tab, `AddonTaskInputModal` for parameterized task actions, and task action buttons in `AddonsGameTab.tsx` and `GameCardAddonsSubmenu.tsx` (`Pinned Add-ons >>`).

## Testing Decisions

- Headless queue, stream parser, argument interpolation, secret redaction, and cross-platform kill-tree tests in `packages/yume-addons/tests/` using injectable `spawnFn`, `killTreeFn`, `targetPlatform`, and `InMemoryAddonFileSystem` (zero host subprocesses or host filesystem I/O).
- Main-process `AddonCredentialVault` and `AddonHostService` tests in `src/main/addons/` using mock `SafeStorageLike` and in-memory `fsPromises`.
- IPC contract validation tests in `src/main/ipc/controllers/addons.controller.test.ts`.
- Renderer unit tests (`vitest`) for `useAddonTasks`, `FloatingTaskDrawer`, `GameCard` launch guard, `AddonCredentialsSection`, `AddonTaskInputModal`, `AddonsGameTab`, `AddonDetailView`, and `GameCardAddonsSubmenu`.

## Out of Scope

- Implementing individual third-party or Org CLI tools (e.g. `yumeshelf/addon-rpgm-pre-translator` belongs in its own standalone repository).
- Persisting completed task history across app restarts (task queue state is in-memory per app session).
- Concurrent multi-task execution (queue is strictly single-active FIFO in 04.3).

## Tickets

- `01` - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue (`tickets/01-task-queue-and-stream-parser.md`)
- `02` - Generalized Add-on Credential Vault, Env Injection & Secret Redaction (`tickets/02-addon-credential-vault.md`)
- `03` - Floating Task Drawer & Play-Button Conflict Guard (`tickets/03-task-drawer-and-credential-ui.md`)
- `04` - Task Action Triggers, Input Popover & Credential Settings UI (`tickets/04-task-actions-input-popover-and-credentials-ui.md`)

> **Critical Path & Shared IPC Files:** The ticket DAG is `01 -> 02 -> 04` and `01 -> 03 -> 04`. Tickets `02` and `03` are both unblocked after `01` but modify the same IPC boundary files (`src/main/ipc/controllers/addons.controller.ts`, `addons.controller.test.ts`, `src/preload.ts`, `src/shared/types/ipc.d.ts`); execute `02` then `03` sequentially (or rebase cleanly if dispatched in parallel).
