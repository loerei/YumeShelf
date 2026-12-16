# 02 — Wire Electron `nodeExecutablePath` in `AddonHostService` / `src/main.ts` & MultiOS Verification

## Epic
PRD: Node/TypeScript Task Runtime Seam and Config Interpolation Hardening

## Status
planned

## Blocked by
- `01.3` — Implement `runtime: 'node'` Spawning, Env Scrubbing, `AddonSessionCoordinator` Wiring & Real Subprocess Tests

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Add structural task-spawner, kill-tree, and `getBaseEnv` DI seams to `AddonHostServiceOptions`, wire the Electron host `process.execPath` into `AddonHostService` -> `TaskRunnerService`, add deterministic in-memory host integration tests exercising the default `TaskRunnerService` constructor and real session-memory `AddonCredentialVault` without bypassing `TaskRunnerService` via `options.taskRunner`, and add and verify the changelog fragment for `3.1.0`.

- [x] 1. **Add Structural `taskSpawnFn`, `taskKillTreeFn` & `getBaseEnv` DI Seams on `AddonHostServiceOptions` (Tidy First $S$)**:
  - **Files:** **[MODIFY]** [addon-host-service.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts)
  - Import `type KillTreeFn` and `type TaskSpawnFn` from `@yumeshelf/addons`, extend `AddonHostServiceOptions` with `readonly taskSpawnFn?: TaskSpawnFn;`, `readonly taskKillTreeFn?: KillTreeFn;`, and `readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;` (zero behavioral change when omitted):
    ```ts
    export interface AddonHostServiceOptions {
      // ...existing options...
      readonly taskSpawnFn?: TaskSpawnFn;
      readonly taskKillTreeFn?: KillTreeFn;
      readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;
    }
    ```
  - Forward `taskSpawnFn` and `taskKillTreeFn` into the default `new TaskRunnerService({ ... })` constructor (`src/main/addons/addon-host-service.ts:307-315`), and forward `...(options.getBaseEnv !== undefined ? { getBaseEnv: options.getBaseEnv } : {})` into **both** the default `new TaskRunnerService({ ... })` constructor and `new AddonSessionCoordinator({ ... })` (`src/main/addons/addon-host-service.ts:418-463`).

- [x] 2. **Expose `nodeExecutablePath` on `AddonHostService` and Pass from `src/main.ts` ($B$)**:
  - **Files:** **[MODIFY]** [addon-host-service.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts), **[MODIFY]** [main.ts](file:///d:/Projects/YumeShelf/src/main.ts)
  - Add `readonly nodeExecutablePath?: string;` to `AddonHostServiceOptions` and forward it alongside the structural seams into the default `TaskRunnerService` constructor:
    ```ts
    this.taskRunner =
      options.taskRunner ??
      new TaskRunnerService({
        fs: this.fs,
        targetPlatform: this.targetPlatform,
        nowFn: this.nowFn,
        logger: this.logger,
        redactOutput: (line) => sanitizeUserPaths(line),
        ...(options.nodeExecutablePath !== undefined
          ? { nodeExecutablePath: options.nodeExecutablePath }
          : {}),
        ...(options.taskSpawnFn !== undefined ? { spawnFn: options.taskSpawnFn } : {}),
        ...(options.taskKillTreeFn !== undefined ? { killTreeFn: options.taskKillTreeFn } : {}),
        ...(options.getBaseEnv !== undefined ? { getBaseEnv: options.getBaseEnv } : {}),
      });
    ```
  - In `src/main.ts`, pass `nodeExecutablePath: process.execPath` when constructing `new AddonHostService({ ... })`.

- [x] 3. **Add Host Integration Tests for `runtime: 'node'` Tasks**:
  - **Files:** **[MODIFY]** [addon-host-service.test.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts)
  - Construct `AddonHostService` (via `createMemoryHarness` spreading `overrides`, **without** passing `options.taskRunner`) with a **real** `AddonCredentialVault` (using the session-memory `safeStorage` stub pattern at `addon-host-service.test.ts:2293`), `nodeExecutablePath: '/custom/electron-runtime'`, `taskSpawnFn: mockSpawn`, `taskKillTreeFn: vi.fn()`, `logger: { warn: warnSpy }`, and `getBaseEnv: () => ({ Node_Options: '--require /evil.js', NODE_EXTRA_CA_CERTS: '/evil.pem', ELECTRON_RUN_AS_NODE: '0', SAFE_HOST_VAR: 'keep' })`, so tests execute `AddonHostService`'s default `TaskRunnerService` and `AddonSessionCoordinator` constructors directly.
  - Use `createMockTaskChild` (`src/main/addons/addon-host-service.test.ts:1737`, which provides `stdout`/`stderr` `PassThrough` streams — not `createFakeChildProcess` at line 144) and declare `progressFormat: 'json-stream'` on the test action.
  - Synchronize spawn and terminal completion deterministically via deferred promises (resolved inside `taskSpawnFn`) and `service.onTaskEvent(...)` listeners rather than `setTimeout(...)` sleeps, and settle spawned mock children (`child.emit('close', 0, null)` / `child.emit('close', 1, null)`) inside `try ... finally` before `await service.dispose()` (with `taskKillTreeFn: vi.fn()` preventing `'win32'` `taskkill` deadlocks and `'linux'`/`'darwin'` host PID signaling).
  - Verify concrete positive and negative outcomes across atomic sub-cases:
    - `AddonHostService` forwards custom `nodeExecutablePath` to its default `TaskRunnerService` and spawns `[entryReal, ...args]` with `ELECTRON_RUN_AS_NODE: '1'` for an installed `runtime: 'node'` task add-on.
    - Unset optional credential (`required: false`) does not block `enqueueAddonTask`; unset required credential (`required: true`) rejects with `CREDENTIAL_MISSING` without invoking `taskSpawnFn`; configured credentials inject their env vars alongside `ELECTRON_RUN_AS_NODE: '1'` and `SAFE_HOST_VAR: 'keep'` while inherited `Node_Options`, `NODE_EXTRA_CA_CERTS`, and `ELECTRON_RUN_AS_NODE: '0'` are scrubbed (with `process.env` untouched).
    - Using a concrete `>= 4`-character secret literal (`const secretValue = 'sk-host-secret-9999'`, satisfying `MIN_REDACT_SECRET_LENGTH = 4`), write `secretValue` into `child.stdout` (`{"percent": 40, "step": "key=sk-host-secret-9999"}\n`) and assert a `running` task event with `step !== null && step.includes('[REDACTED]') && !step.includes(secretValue)`.
    - Write `secretValue` alongside a user home path (e.g., `C:\Users\alice\game`) into `child.stderr` and emit non-zero exit (`child.emit('close', 1, null)`), calling `warnSpy.mockClear()` immediately before running (or selecting the call matching `msg === 'Task execution failed' && meta?.taskId === failedTask.taskId`), asserting the terminal event has `status === 'failed'`, `errorMessage.includes('[REDACTED]')`, and `!errorMessage.includes(secretValue)`, and asserting `warnSpy` receives the structured `'Task execution failed'` entry with `operation: 'task.run'`, `runtime: 'node'`, `exitCode: 1`, `signal: null`, `finishedAt: 1_700_000_000_000`, `error` containing `'[REDACTED]'` and `'<USER_DIR>'`, and `JSON.stringify(meta)` excluding `'sk-host-secret-9999'` and `'alice'` (in addition to a clean `child.emit('close', 0, null)` completion case).
    - `configSchema` defaults and optional unset placeholders interpolate cleanly through `enqueueAddonTask` even when `gameRecord.addons` has no saved entry for the task add-on.
    - Live cancellation sub-case exercising `service.cancelAddonTask(enqueued.taskId)` against an unsettled `runtime: 'node'` mock child without overriding `options.taskRunner`, directly verifying `taskKillTreeFn` DI seam forwarding:
      ```ts
      let activeChild: (ChildProcess & EventEmitter) | undefined;
      const spawnDeferred = createDeferred<ChildProcess & EventEmitter>();
      const terminalDeferred = createDeferred<AddonTaskRecord>();
      const taskKillTreeFn = vi.fn(async (_pid: number) => {
        activeChild?.emit('close', null, 'SIGKILL');
      });
      const mockSpawn: TaskSpawnFn = (command) => {
        if (command === 'taskkill') {
          // Prevents fallback process.kill(pid, 'SIGKILL') on win32 if killTreeFn was unwired
          const killer = createMockTaskChild(9999);
          queueMicrotask(() => killer.emit('close', 0, null));
          return killer;
        }
        const child = createMockTaskChild(5432);
        activeChild = child;
        spawnDeferred.resolve(child);
        return child;
      };

      // Register onTaskEvent listener BEFORE enqueueAddonTask
      service.onTaskEvent((ev) => {
        if (
          ev.task.status === 'completed' ||
          ev.task.status === 'failed' ||
          ev.task.status === 'cancelled'
        ) {
          terminalDeferred.resolve(ev.task);
        }
      });

      const enqueued = await service.enqueueAddonTask({ /* runtime: 'node' addon */ });
      await spawnDeferred.promise;
      const cancelled = await service.cancelAddonTask(enqueued.taskId);
      const terminal = await terminalDeferred.promise;

      expect(cancelled).toBe(true);
      expect(taskKillTreeFn).toHaveBeenCalledTimes(1);
      expect(taskKillTreeFn).toHaveBeenCalledWith(5432);
      expect(terminal.status).toBe('cancelled');
      expect(service.listAddonTasks().active).toBeNull();
      ```

- [x] 4. **Add Changelog Fragment**:
  - **Files:** **[NEW]** [27-addon-node-task-runtime.md](file:///d:/Projects/YumeShelf/.changes/27-addon-node-task-runtime.md)
  - Create `.changes/27-addon-node-task-runtime.md` with frontmatter `bump: minor` documenting `runtime: 'node'` support for cross-platform `strategy: 'task'` add-ons and `configSchema` default/optional task argument interpolation.

- [x] 5. **Run Full Verification Suite, Changelog Check & SemVer Plan**:
  - Execute `pnpm --filter @yumeshelf/addons test && pnpm exec vitest run src/main/addons/addon-host-service.test.ts && pnpm run typecheck && pnpm run build:main && pnpm run changes:check .changes/27-addon-node-task-runtime.md && pnpm run changes:plan` to verify headless package tests, host integration tests, typecheck, main build, valid changelog YAML frontmatter/body, and `27-addon-node-task-runtime.md (minor)` producing at least a `minor` bump (`3.0.0 -> 3.1.0` on current baseline).

## Acceptance Criteria
- [x] `AddonHostServiceOptions` accepts and forwards `taskSpawnFn`, `taskKillTreeFn`, `getBaseEnv`, and `nodeExecutablePath` into its default `TaskRunnerService` constructor, forwards `getBaseEnv` into `AddonSessionCoordinator`, and `src/main.ts` passes `nodeExecutablePath: process.execPath`.
- [x] Host integration tests run without overriding `options.taskRunner` using a real session-memory `AddonCredentialVault`, `getBaseEnv`, `logger: { warn: warnSpy }`, `createMockTaskChild`, and `progressFormat: 'json-stream'`, verifying custom `nodeExecutablePath` forwarding, `runtime: 'node'` execution, `ELECTRON_RUN_AS_NODE: '1'` and `Node_Options`/`NODE_EXTRA_CA_CERTS` scrubbing (`process.env` untouched), optional vs. required (`CREDENTIAL_MISSING`) credential checks, positive `[REDACTED]` assertions on both stdout progress and non-zero stderr failure for `'sk-host-secret-9999'` alongside a clean `close(0, null)` completion, isolated `warnSpy` assertions verifying structured `'Task execution failed'` metadata (`operation: 'task.run'`, `runtime: 'node'`, `exitCode: 1`, `signal: null`, `finishedAt: 1_700_000_000_000`, `error` containing `'[REDACTED]'` and `'<USER_DIR>'`, and `JSON.stringify(meta)` excluding `'sk-host-secret-9999'` and `'alice'`), `configSchema` default/optional interpolation deterministically through `AddonHostService.enqueueAddonTask`, and live `service.cancelAddonTask(task.taskId)` invocation proving the injected `taskKillTreeFn` is called once with `child.pid`, returns `true`, emits terminal `status: 'cancelled'`, and clears `service.listAddonTasks().active` to `null`.
- [x] `.changes/27-addon-node-task-runtime.md` passes `pnpm run changes:check .changes/27-addon-node-task-runtime.md` and `pnpm run changes:plan` lists `27-addon-node-task-runtime.md (minor)` with at least a `minor` bump (`3.0.0 -> 3.1.0` on current baseline).
- [x] Execute automated verification command: `pnpm --filter @yumeshelf/addons test && pnpm exec vitest run src/main/addons/addon-host-service.test.ts && pnpm run typecheck && pnpm run build:main && pnpm run changes:check .changes/27-addon-node-task-runtime.md && pnpm run changes:plan`.

## Verification Command
```bash
pnpm --filter @yumeshelf/addons test && pnpm exec vitest run src/main/addons/addon-host-service.test.ts && pnpm run typecheck && pnpm run build:main && pnpm run changes:check .changes/27-addon-node-task-runtime.md && pnpm run changes:plan
```
