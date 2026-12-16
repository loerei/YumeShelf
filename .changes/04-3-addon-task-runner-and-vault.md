---
bump: minor
---

- Added `strategy: 'task'` add-on execution in `@yumeshelf/addons`: manifest validation (`actions[]`, `inputSchema`, `credentialsSchema`, `progressFormat`), safe `shell: false` argument interpolation, line-buffered stream progress parsing, FIFO `TaskRunnerService` with MultiOS process-tree cancellation, and bidirectional mutual exclusion with active game launches.
- Added multi-tenant encrypted `AddonCredentialVault` (`safeStorage` + `0o600` + `session-memory` fallback) with env-only credential injection for both `task` and `companion` add-ons, blocked system env-var enforcement, `[REDACTED]` output scrubbing, and boolean-only IPC status endpoints.
- Added `FloatingTaskDrawer`, Play-button task conflict guard, `AddonCredentialsSection` inside `AddonDetailView`'s `Settings` tab, `AddonTaskInputModal`, and task action triggers in `AddonsGameTab` and `Pinned Add-ons >>` with 5-locale parity.
