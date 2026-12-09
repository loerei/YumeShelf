# 01 - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` and `04.2-addon-host-and-ui` land and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Task Manifest Contracts & Safe Parameter Interpolation**:
  - **Target Area / Seam:** `@yumeshelf/addons` manifest parser & task runner subsystem (TBD post-!REC)
  - Extend `AddonStrategy` with `'task'` and parse `actions[]` (`argsTemplate`, `inputSchema`, `progressFormat`, `cancellable`).
  - Interpolate arguments strictly without shell expansion (`shell: false`), pruning unset optionals and forbidding secret interpolation into CLI arguments.
- [ ] 2. **Line-Buffered Stream Parser & FIFO `TaskRunnerService`**:
  - **Target Area / Seam:** `@yumeshelf/addons` task queue + `src/main/addons/` host adapter (TBD post-!REC)
  - Enforce single active task FIFO queue, mutual exclusion with `isGameActive(gameKey)`, line-buffered `json-stream`/`percent`/`regex` stdout parsing, `SIGTERM` -> `SIGKILL` cancellation, and `before-quit` teardown.

## Acceptance Criteria
- [ ] Task queue executes at most one active job at a time, blocks conflicting game launches/tasks, and parses chunked stdout without JSON framing errors.
- [ ] Cancellation and app shutdown terminate the active child process tree cleanly.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/addons test && pnpm run test:node` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons test && pnpm run test:node
```
