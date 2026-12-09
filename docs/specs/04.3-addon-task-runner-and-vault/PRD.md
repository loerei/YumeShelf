# PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `5f064e8`
- **Upstream Prerequisite:** `04.1-addon-core-package`, `04.2-addon-host-and-ui`

## Problem Statement

Epics 04.1 and 04.2 establish launch-bound add-ons (`launch-args`, `shim`, `companion`, `composite`), host persistence, and the unified Add-on Manager UI, but batch CLI tools (such as RPG Maker pre-translators, asset extractors, or patchers) require queued background execution with streaming progress, cancellation, mutual exclusion with active game sessions, and secure per-addon credential storage (BYOK API keys, VIP tokens).

## Solution

1. **Task Queue Execution Engine (`strategy: 'task'`):** Extend `@yumeshelf/addons` manifest and runtime with a FIFO single-active task queue, `shell: false` spawning, safe parameter interpolation (built-ins > action inputs > tool config, never interpolating secrets into CLI args), line-buffered `stdout` progress parsing (`json-stream`, `percent`, `regex`), cancellation (`SIGTERM` -> `SIGKILL`), and mutual exclusion against running game sessions.
2. **Generalized Addon Credential Vault:** Build a multi-tenant encrypted credential store (`userData/credentials.enc`) reusing the OS keychain (`safeStorage`) architecture established by `TranslationSecretStore` (Epic 17) with redaction (`[REDACTED]`), injecting secrets into task/companion child processes exclusively via environment variables (`envVar` / `YUMESHELF_CREDENTIAL_<KEY>`).
3. **Floating Task Drawer & Action Popovers (React 19):** Non-blocking bottom-right drawer displaying live progress, current step, queue state, and cancellation; adaptive "Play" button guard when a task targets a game; interactive `inputSchema` popover and credential settings modal.

## User Stories

1. As a player, I want to trigger batch add-on actions (e.g. Pre-Translate, Revert) from the Game Card submenu or Tools view so that long-running CLI tools execute cleanly in the background.
2. As a player, I want a non-blocking Floating Task Drawer with progress percentage, current step, and a Cancel button so that I can keep browsing while tasks run.
3. As a player, I want to store and test per-addon API keys or tokens securely without exposing secrets in logs or process command lines.

## Implementation Decisions

- Extend `@yumeshelf/addons` (`AddonStrategy` adds `'task'`, `AddonActionSpec`, `AddonCredentialField`).
- Keep headless queue, stream parser, and parameter interpolator in `packages/yume-addons/`; keep Electron `safeStorage` vault binding and IPC broadcaster in `src/main/addons/`.
- Standalone batch tools (such as `yumeshelf/addon-rpgm-pre-translator`) live in separate GitHub Organization repositories consuming the `04.3` manifest contract.

## Upstream Assumptions

- `04.1-addon-core-package` and `04.2-addon-host-and-ui` have landed `packages/yume-addons`, `src/main/addons/`, `PlaytimeSessionManager.isGameActive()`, `AddonsManagerModal`, and `GameCardAddonsSubmenu`.
- `TranslationSecretStore` (`safeStorage` + atomic persistence) pattern from Epic 17 remains available as reference/shared seam.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Adds `task` actions to the 3-tier `GameCard` submenu and Tools view, Floating Task Drawer overlay, Play-button task-conflict popover, and per-addon credential modal.

## Testing Decisions

- Headless queue, stream parser, secret redaction, and vault encryption tests in-memory with mock `spawnFn`, `killTreeFn`, and `SafeStorageLike`.
- UI drawer hydration, cancel flow, and mutual exclusion tests via `vitest`.

## Out of Scope

- Implementing individual third-party or Org CLI tools (e.g. `yumeshelf/addon-rpgm-pre-translator` belongs in its own standalone repository).

## Tickets

- `01` - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue (`tickets/01-task-queue-and-stream-parser.md`)
- `02` - Generalized Addon Credential Vault & Secret Redaction (`tickets/02-addon-credential-vault.md`)
- `03` - Floating Task Drawer, Action Input Popover & Credential Modal (`tickets/03-task-drawer-and-credential-ui.md`)
