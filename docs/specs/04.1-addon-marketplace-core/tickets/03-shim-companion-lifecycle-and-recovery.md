# 03 - Shim Mirroring, Collision Guard, Companion Supervisor & Crash Recovery

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
- `01` - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Runtime conflicts between non-colliding add-ons inside games are Out of Scope.

- [ ] 1. **Headless `AddonLifecycleEngine` (Launch Args, Shim Collision Guard, Mirroring & Crash Recovery)**:
  - **Files:** **[NEW]** [lifecycle-engine.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/lifecycle-engine.ts)
  - Resolve enabled add-ons for a game into merged `launchArgs`/`launchEnv` (`launch-args` / `composite`) and transactional shim sets (`shim` / `composite`).
  - **Pre-Launch Shim File Collision Guard:** Before copying any file in `prepareLaunch`, compute normalized target paths across all enabled shim/composite add-ons; if any two add-ons target the same relative path in `gameDir`, throw typed `ShimFileCollisionError` listing both add-on IDs and the colliding path (protecting `.yumeshelf-bak` vanilla rollback integrity).
  - On `prepareLaunch`: detect stale `.yumeshelf-session.json` and run rollback first, back up colliding vanilla files to `<name>.yumeshelf-bak`, write `.yumeshelf-session.json` atomically (`status: 'deploying'` -> `'active'`), validate strict containment inside `addonDir` and `gameDir` (`realpath` symlink check), mirror files recursively, and record created directories for reverse depth-first cleanup.
  - On `cleanupSession` and `recoverCrashedSessions(targetDirs)`: restore `.yumeshelf-bak` files, unlink deployed shims and empty created directories (ignoring `ENOTEMPTY`), and handle corrupted `.yumeshelf-session.json` via fallback `*.yumeshelf-bak` scan.
- [ ] 2. **Headless `CompanionSupervisor`**:
  - **Files:** **[NEW]** [companion-supervisor.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/companion-supervisor.ts), **[MODIFY]** [src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Spawn `companion` / `composite` executables with `shell: false` (blocking raw `.bat`/`.cmd` without explicit interpreter), track spawned PIDs per `gameKey`, and terminate process trees cleanly (`SIGTERM` -> `SIGKILL` or Windows `taskkill /F /T /PID` via injectable `killTreeFn`) on game exit or `dispose()`.
- [ ] 3. **Lifecycle, Collision & Crash Recovery Test Suite**:
  - **Files:** **[NEW]** [lifecycle-engine.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/lifecycle-engine.test.ts), **[NEW]** [companion-supervisor.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/companion-supervisor.test.ts)
  - Test launch-args merging, `ShimFileCollisionError` fail-fast with zero disk mutation on collision, shim backup/revert, symlink escape rejection, partial deployment rollback, corrupted `.yumeshelf-session.json` crash recovery, and LIFO companion teardown before shim deletion.

## Acceptance Criteria
- [ ] `prepareLaunch` detects target-path collisions between two enabled shim add-ons and throws `ShimFileCollisionError` before touching `gameDir`.
- [ ] `AddonLifecycleEngine` mirrors/reverts shims and `recoverCrashedSessions` restores `.yumeshelf-bak` backups even when `.yumeshelf-session.json` is truncated or corrupted.
- [ ] `CompanionSupervisor` enforces `shell: false` and terminates tracked companion trees on exit and `dispose()`.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/addons test`.

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons test
```
