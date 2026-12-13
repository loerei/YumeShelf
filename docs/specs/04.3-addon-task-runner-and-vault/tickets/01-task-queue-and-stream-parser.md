# 01 - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

## Status
planned

## Blocked by
None - `04.1-addon-core-package` and `04.2-addon-host-and-ui` have landed on `epic/addons-platform` (`d65c96b`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Task Manifest Contracts & Error Taxonomy (`@yumeshelf/addons`)**:
  - **Files:** **[MODIFY]** [types.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/types.ts), **[MODIFY]** [manifest-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts), **[MODIFY]** [errors.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/errors.ts), **[MODIFY]** [manifest-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-parser.test.ts)
  - Extend `AddonStrategy` with `'task'` and add `TaskVariantAsset`, `AddonActionInputField`, `AddonActionProgressFormat`, `AddonActionSpec`, and `TaskAddonManifest` union member.
  - Validate `strategy: 'task'` manifests in `parseAddonManifest()`: require non-empty `variants` (each with valid relative `entryPoint` and no `.bat`/`.cmd` script extension), non-empty `actions[]` with unique slug `id` (`^[a-z0-9][a-z0-9-]{0,63}$`), bounded `argsTemplate` array (max 64 entries, each string max 1024 chars), valid `progressFormat` (`'json-stream' | 'percent' | 'regex'`; when `'regex'`, require `progressRegex` under 256 chars without nested quantifiers / catastrophic backtracking), optional `mutatesGameFiles` boolean (default `true`), and optional `cancellable` boolean (default `true`).
  - Add unit tests in `packages/yume-addons/tests/manifest-parser.test.ts` covering `strategy: 'task'`, `actions[]`, `inputSchema`, `progressFormat`/`progressRegex` ReDoS guard, `.bat`/`.cmd` rejection, and compile-time union narrowing.
  - Add `AddonErrorCode` entries: `'TASK_GAME_ACTIVE_CONFLICT'`, `'GAME_LAUNCH_TASK_CONFLICT'`, `'TASK_ACTION_NOT_FOUND'`, `'TASK_INVALID_INPUT'`, `'TASK_QUEUE_FULL'`, `'TASK_EXEC_BLOCKED'`.
  ```ts
  export type AddonStrategy = 'launch-args' | 'shim' | 'companion' | 'composite' | 'task';

  export type AddonActionProgressFormat = 'json-stream' | 'percent' | 'regex';

  export interface AddonActionInputField {
    readonly key: string;
    readonly type: 'string' | 'number' | 'boolean' | 'select';
    readonly label: string;
    readonly description?: string;
    readonly default?: string | number | boolean;
    readonly required?: boolean;
    readonly options?: readonly string[];
  }

  export interface AddonActionSpec {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    readonly argsTemplate: readonly string[];
    readonly inputSchema?: readonly AddonActionInputField[];
    readonly progressFormat?: AddonActionProgressFormat;
    readonly progressRegex?: string;
    readonly mutatesGameFiles?: boolean; // default true
    readonly cancellable?: boolean; // default true
  }

  export interface AddonTaskBase {
    readonly taskId: string;
    readonly seq: number;
    readonly gameKey: string;
    readonly gameName?: string;
    readonly addonId: string;
    readonly addonName: string;
    readonly actionId: string;
    readonly actionLabel: string;
    readonly mutatesGameFiles: boolean;
    readonly cancellable: boolean;
    readonly createdAt: number;
  }

  export type AddonTaskRecord =
    | (AddonTaskBase & { readonly status: 'queued' })
    | (AddonTaskBase & {
        readonly status: 'running';
        readonly startedAt: number;
        readonly percent: number | null;
        readonly step: string | null;
        readonly cancelling?: boolean;
      })
    | (AddonTaskBase & {
        readonly status: 'completed';
        readonly startedAt: number;
        readonly finishedAt: number;
      })
    | (AddonTaskBase & {
        readonly status: 'failed';
        readonly startedAt?: number;
        readonly finishedAt: number;
        readonly errorCode?: AddonErrorCode;
        readonly errorMessage: string;
      })
    | (AddonTaskBase & {
        readonly status: 'cancelled';
        readonly startedAt?: number;
        readonly finishedAt: number;
      });

  export interface AddonTaskListSnapshot {
    readonly active: (AddonTaskRecord & { readonly status: 'running' }) | null;
    readonly queued: readonly (AddonTaskRecord & { readonly status: 'queued' })[];
    readonly recent: readonly (AddonTaskRecord & {
      readonly status: 'completed' | 'failed' | 'cancelled';
    })[];
  }

  export type AddonTaskEvent = {
    readonly seq: number;
    readonly task: AddonTaskRecord;
  };
  ```

- [ ] 2. **Safe Argument Interpolator, Input Validator & Line-Buffered Stream Parser**:
  - **Files:** **[NEW]** [task-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-parser.ts), **[NEW]** [task-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/task-parser.test.ts)
  - Implement `interpolateTaskArgs(template, context)`: resolves `{{key}}` tokens with strict precedence (`builtIns > actionInputs > addonSettings`) without shell expansion; built-ins are strictly `gameDir`, `gameExe`, `gameKey`, `addonDir`.
  - Reject any placeholder key matching `FORBIDDEN_KEYS` (`__proto__`, `constructor`, `prototype`), `credential.*`, `secret.*`, or unknown required placeholders (`AddonError('TASK_INVALID_INPUT', ...)`). Perform all lookups across `builtIns`, `actionInputs`, and `addonSettings` strictly via `Object.hasOwn(obj, key)` (never plain `obj[key]` which resolves `Object.prototype` properties like `toString` or `valueOf`). Prune optional flag+value pairs when an optional placeholder resolves to `undefined` or `''` (e.g. `['--lang', '{{targetLang}}']` drops both tokens if `targetLang` is unset and optional). Reject NUL bytes (`\0`) in any interpolated argument.
  - Implement `validateTaskActionInputs(inputSchema, rawInputs)` in `packages/yume-addons/src/task-parser.ts` (re-exported from `packages/yume-addons/src/index.ts`): parse `rawInputs` strictly against `action.inputSchema`, rejecting any undeclared key (preventing renderer-supplied `inputs` from shadowing `addonSettings`), enforcing declared field `type` (`string`, `number` with `Number.isFinite`, `boolean`, `select` with membership in `field.options`), enforcing `required` fields, and rejecting NUL bytes (`\0`).
  - Add adversarial unit tests in `packages/yume-addons/tests/task-parser.test.ts` (importing `interpolateTaskArgs`, `validateTaskActionInputs`, and `LineBufferedProgressParser` from `../dist/index.js`) covering `{{constructor}}`/`{{toString}}` placeholders, undeclared `inputs` keys attempting to shadow `addonSettings`, invalid `select` options, and oversized `step` strings (`> 1 KiB`) truncated to `MAX_TASK_STEP_CHARS = 256`.
  - Implement `LineBufferedProgressParser`: buffers arbitrary chunk splits across `\r\n` and `\n` (enforcing a 64 KiB max line buffer cap to prevent unbounded memory growth), exposes an EOF `flush()` method (called on `stdout` `'end'`/`'close'` so a final progress line without a trailing newline is still parsed before task completion), truncates parsed `step` labels to `MAX_TASK_STEP_CHARS = 256`, and parses:
    - `json-stream`: JSON object lines with `{ percent?: number, step?: string, message?: string }` (clamping `percent` to `[0, 100]`, ignoring non-JSON lines safely).
    - `percent`: extracts `0..100%` progress token from line.
    - `regex`: executes validated capture group `1` as percentage (clamped `[0, 100]`) and optional group `2` as step label.

- [ ] 3. **Headless FIFO `TaskRunnerService` & MultiOS Process-Tree Cancellation**:
  - **Files:** **[NEW]** [task-runner.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-runner.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts), **[NEW]** [task-runner.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/task-runner.test.ts), **[MODIFY]** [exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/exports-smoke.test.ts)
  - Implement `TaskRunnerService implements AsyncDisposable` with injectable `fs`, `spawnFn`, `killTreeFn`, `processKillFn` (`?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void`, defaulting to `process.kill`), `targetPlatform` (`= process.platform`), `gracefulShutdownTimeoutMs` (`= DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS`, 5000), `maxQueueLength` (`= 50`), `maxRecentHistory` (`= 20`), `nowFn`, and `logger`. Import and reuse `KillTreeFn` and `DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS` from `companion-supervisor.ts` (or a shared internal `process-tree.ts` helper) rather than re-declaring colliding exports in `index.ts`.
  - Enforce single-active FIFO execution (`queued -> running -> completed | failed | cancelled`), containment check (`isStrictlyContained(addonDirReal, entryReal)` via `fs.realpath`), `shell: false`, `windowsHide: true`, and `.bat`/`.cmd` block.
  - Bound live `stderr` capture inside `child.stderr.on('data', ...)` to a fixed rolling tail buffer (`MAX_STDERR_TAIL_BYTES = 16 * 1024`, retaining only the most recent 16 KiB) so `stderr` is never accumulated into an unbounded `Buffer[]` or string before `'close'`. Enforce explicit IPC payload caps before emitting `AddonTaskEvent`: truncate `AddonTaskRecord.step` to `MAX_TASK_STEP_CHARS = 256` and `AddonTaskRecord.errorMessage` to `MAX_TASK_ERROR_CHARS = 2048` (after secret redaction).
  - Each active task execution MUST enforce lifecycle idempotency, spawn-error recovery, and subscriber isolation:
    - Use a `settled` boolean guard so `finalize()` runs at most once even if both `'error'` and `'close'` fire on the `ChildProcess`.
    - Handle both synchronous `spawnFn()` throws and async `child.on('error')` events (where `child.pid` may be `undefined` and `'close'` may not fire) by invoking `finalize()` with `status: 'failed'`.
    - Guard `killTreeFn` calls against `child.pid === undefined`.
    - Commit state strictly before invoking external subscribers in `finalize()`: set `settled = true`, clear `this.active = null`, and record the terminal task in `recent` BEFORE invoking `onTaskEvent` listeners (inside per-listener `try/catch`, logging failures via `safeLog`), and finally advance the FIFO queue so re-entrant subscribers calling `listTasks()` or `hasBlockingTaskForGame()` observe committed state and throwing subscribers cannot deadlock the queue.
  - Accept an optional lazy `resolveEnv?: () => Promise<{ env: Record<string, string>; secretValues: string[] }>` callback on the enqueue request and invoke it immediately before `spawnFn` when the task transitions from `queued -> running`:
    - Unconditionally re-check `if (cancelling || this.isDisposed)` immediately before `this.spawnFn(...)` — i.e., after **both** async `this.fs.realpath(...)` containment checks and any optional `await resolveEnv()` — rather than only inside a `resolveEnv` branch. If true, skip `spawnFn`, finalize the task as `cancelled`, commit state (`this.active = null`, record in `recent`), emit the terminal `AddonTaskEvent`, and advance the FIFO queue (when not disposed).
    - Wrap `await resolveEnv()` in `try/catch` so any rejection (including `AddonError('CREDENTIAL_MISSING', ...)`) transitions the task to `failed` with its `errorCode`, commits state (`this.active = null`, record in `recent`), emits the terminal `AddonTaskEvent`, and advances the FIFO queue.
  - Default `killTreeFn` (or a shared `createDefaultKillTreeFn({ targetPlatform, spawnFn, processKillFn, gracefulShutdownTimeoutMs })` factory) branches on `targetPlatform`: on `win32`, runs `taskkill /PID <pid> /T /F` via `spawnFn` (`shell: false`, `windowsHide: true`, fallback `processKillFn(pid, 'SIGKILL')`); on POSIX, spawns with `detached: true` and signals `processKillFn(-pid, 'SIGTERM')`, escalating to `processKillFn(-pid, 'SIGKILL')` after `gracefulShutdownTimeoutMs`.
  - Maintain a strictly monotonic `seq` counter incremented on every emitted `AddonTaskEvent` and exposed on `AddonTaskRecord.seq`.
  - Expose `enqueue()` (which MUST immediately throw `new AddonError('TASK_EXEC_BLOCKED', 'TaskRunnerService has been disposed', { operation: 'task.enqueue' })` if `this.isDisposed` is `true`, and otherwise synchronously mutate `this.queued` or `this.active` before returning or scheduling the async queue pump so `hasBlockingTaskForGame(gameKey)` becomes `true` in the same JS turn), `cancel(taskId)` (cancels queued tasks immediately or terminates active process tree; on a `running` task with `cancellable === false`, treat user-initiated `cancel(taskId)` as a rejected/no-op while `queued` tasks remain cancellable), `cancelByAddon(addonId: string): Promise<void>` (always force-terminates all queued and active tasks targeting `addonId` regardless of `cancellable`), `listTasks(): AddonTaskListSnapshot` (returning `{ active, queued, recent }`), `hasBlockingTaskForGame(gameKey)`, `hasTaskForAddon(addonId: string): boolean` (returning `this.active?.addonId === addonId || this.queued.some((task) => task.addonId === addonId)`), `onTaskEvent(listener: (event: AddonTaskEvent) => void)` (throttling progress emissions to at most once per 100 ms while emitting terminal transitions immediately, and clearing any pending trailing throttle timer in `finalize()` and `dispose()`), and `dispose()` (`Symbol.asyncDispose`) always force-terminating the active process tree regardless of `cancellable` and cancelling queued jobs.
  - Re-export all new types (`AddonTaskBase`, `AddonTaskRecord`, `AddonTaskListSnapshot`, `AddonTaskEvent`, etc.), parser utilities (`interpolateTaskArgs`, `validateTaskActionInputs`, `LineBufferedProgressParser`), and `TaskRunnerService` from `packages/yume-addons/src/index.ts`, and add `'TaskRunnerService'`, `'interpolateTaskArgs'`, `'validateTaskActionInputs'`, and `'LineBufferedProgressParser'` to `requiredExports` in `packages/yume-addons/tests/exports-smoke.test.ts`.
  - In `packages/yume-addons/tests/task-runner.test.ts`, import `AddonTaskRecord`, `AddonTaskListSnapshot`, and `AddonTaskEvent` from the public entrypoint (`../dist/index.js`); use `node:test` fake timers (`t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })` or equivalent) to deterministically verify:
    - the 100 ms `onTaskEvent` progress throttle (plus immediate terminal emission),
    - both `win32` and POSIX default kill-tree paths via `targetPlatform`, `spawnFn`, and `processKillFn` (including `SIGTERM` -> `SIGKILL` escalation at `gracefulShutdownTimeoutMs` and timer cleanup on clean exit/`dispose()`),
    - monotonic `seq` ordering, cancellation/disposal during `await resolveEnv()`, `cancel(taskId)` or `dispose()` invoked while `fs.realpath()` is pending (with `resolveEnv` omitted) preventing `spawnFn` from being called and finalizing the task as `cancelled`, `enqueue()` throwing `TASK_EXEC_BLOCKED` after `dispose()`, `resolveEnv()` rejection advancing the queue, `cancelByAddon()`, and `hasTaskForAddon(addonId)` returning `true` while a task for `addonId` is active or queued and `false` after completion or cancellation,
    - bounded `stderr` tail and `step`/`errorMessage` caps exclusively through public `AddonTaskEvent` / `AddonTaskRecord` outputs: feed a recognizable prefix marker, `> 64 KiB` of `stderr` filler, and a recognizable suffix marker before a non-zero exit (plus an oversized `> 1 KiB` `step` string), asserting `step.length <= 256`, `errorMessage.length <= 2048`, the suffix marker is preserved, and the evicted prefix marker is absent,
    - spawn-error and subscriber-isolation resilience: (a) a mock `ChildProcess` with `pid === undefined` emitting `'error'` (`ENOENT`) without `'close'` transitions the task to `failed` and immediately advances the next queued task, (b) emitting `'close'` after `'error'` on the same mock `ChildProcess` does not emit a duplicate terminal `AddonTaskEvent` or double-advance the queue, (c) a synchronous `spawnFn()` throw transitions the task to `failed` and advances the next queued task, and (d) a throwing `onTaskEvent` listener does not prevent subsequent listeners from receiving the event or prevent FIFO queue advancement.

- [ ] 4. **Host Integration, Bidirectional Mutual Exclusion & `before-quit` Teardown**:
  - **Files:** **[MODIFY]** [addon-host-service.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts), **[MODIFY]** [addon-host-service.test.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts)
  - Instantiate `TaskRunnerService` inside `AddonHostService` (injectable via `AddonHostServiceOptions.taskRunner`).
  - Add `enqueueAddonTask({ gameKey, addonId, actionId, inputs })`, `cancelAddonTask(taskId)`, `listAddonTasks()`, and `onTaskEvent(listener)` on `AddonHostService`. Validate `inputs` strictly against `action.inputSchema` via `validateTaskActionInputs` (imported from `@yumeshelf/addons`) before interpolating args, and add adversarial unit tests in `src/main/addons/addon-host-service.test.ts` verifying undeclared `inputs` keys and invalid `select` options are rejected.
  - Enforce bidirectional mutual exclusion (including closing the async `handleBeforeLaunch()` TOCTOU window via an in-flight launch guard `private readonly launchingGameKeys = new Set<string>()`):
    - `enqueueAddonTask` MUST re-check both active sessions and in-flight launches **synchronously immediately before** calling `this.taskRunner.enqueue(...)` — with zero `await` boundaries between the check and synchronous insertion into `TaskRunnerService`'s queue/active state:
      ```ts
      // After all async lookups (installedStore.load, libraryState.getGameRecord, vault.getStatus):
      const mutatesGameFiles = action.mutatesGameFiles !== false;
      if (
        mutatesGameFiles &&
        (this.playtimeSessionManager.isGameActive(gameKey) || this.launchingGameKeys.has(gameKey))
      ) {
        throw new AddonError('TASK_GAME_ACTIVE_CONFLICT', ...);
      }
      // Synchronous enqueue immediately makes hasBlockingTaskForGame(gameKey) === true
      return this.taskRunner.enqueue({ ... });
      ```
      Add synchronized unit tests in `src/main/addons/addon-host-service.test.ts`:
      1. Where `playtimeSessionManager.isGameActive(gameKey)` transitions from `false` to `true` during the async `libraryState.getGameRecord` / `installedStore.load` lookup inside `enqueueAddonTask()`, asserting that `enqueueAddonTask()` rejects with `TASK_GAME_ACTIVE_CONFLICT` and does not enqueue the task.
      2. Using the existing `createDeferred()` helper, where `enqueueAddonTask()` is called while `handleBeforeLaunch()` is suspended on an async lookup (`libraryState.getGameRecord`), asserting: (a) `enqueueAddonTask()` rejects with `TASK_GAME_ACTIVE_CONFLICT` and does not enqueue the task while suspended, and (b) once the deferred promise settles (both on resolution with `isGameActive(gameKey) === false` and on rejection), `launchingGameKeys` is released by `finally` so a subsequent `enqueueAddonTask()` call succeeds.
    - Existing `handleBeforeLaunch(context)` session hook MUST synchronously check `if (this.taskRunner.hasBlockingTaskForGame(context.gameKey)) { throw new AddonError('GAME_LAUNCH_TASK_CONFLICT', ...); }` at the very top of `handleBeforeLaunch` **before** any `await` (before loading `gameRecord` or checking `if (enabledConfigs.length === 0) return undefined;`), then synchronously mark `context.gameKey` in `this.launchingGameKeys` and release it in a `try { ... } finally { ... }` block wrapping the entire method body. Add a dedicated test in `src/main/addons/addon-host-service.test.ts` where `gameRecord.addons = []` (zero enabled launch-bound add-ons) and a mutating task is active or queued, asserting `onBeforeLaunch` still throws `GAME_LAUNCH_TASK_CONFLICT`.
    - Before overwriting an add-on's install directory during in-place update (`install` / `importLocalArchive`), cancel any active/queued tasks for that `addonId` via `await this.taskRunner.cancelByAddon(addonId)` (or reject if active) so Windows binary replacement does not fail with `EBUSY`/`EPERM`.
    - Guard background auto-updates in both `syncRegistryAndAutoUpdate()` (alongside `if (await this.isAddonUsedByActiveGame(inst.id)) continue;`) and `runGuardedAutoUpdateForAddon()` (alongside `if (await this.isAddonUsedByActiveGame(addonId)) return existing;`) by checking `if (this.taskRunner.hasTaskForAddon(addonId))` and deferring/skipping the background auto-update (never killing a user's running task during background auto-update). Add a synchronized unit test in `src/main/addons/addon-host-service.test.ts` asserting that after `listCatalog()` runs with a newer remote version while a task for `addonId` is active or queued, `(await installedStore.load()).addons` still has the prior version and the active task remains running.
  - Wire `await this.taskRunner.dispose()` inside `AddonHostService.dispose()` (already invoked by `createBeforeQuitFlushHandler` in `src/main/window/app-lifecycle.ts`), wrapped in its own independent `try/catch` (or `Promise.allSettled`) separate from `this.companionSupervisor.dispose()` so a teardown error in one subsystem cannot skip tearing down the other during `before-quit`.

## Acceptance Criteria
- [ ] `parseAddonManifest()` validates `strategy: 'task'` manifests, `actions[]`, `inputSchema`, and `progressFormat` while rejecting `.bat`/`.cmd` entrypoints, invalid regex patterns, and malformed action specs.
- [ ] `interpolateTaskArgs()` and `validateTaskActionInputs()` enforce `Object.hasOwn()` lookup safety, reject `FORBIDDEN_KEYS` (`__proto__`, `constructor`, `prototype`), secret tokens, undeclared input keys, invalid types/`select` options, and NUL bytes, enforce precedence (`builtIns > actionInputs > addonSettings`), and prune unset optional flag/value pairs without shell invocation.
- [ ] `LineBufferedProgressParser` accurately parses chunked `\r\n` and `\n` stdout across `json-stream`, `percent`, and `regex` modes without framing errors or unbounded buffering, and truncates `step` labels to `MAX_TASK_STEP_CHARS = 256`.
- [ ] `TaskRunnerService` executes strictly 1 active task at a time in FIFO order (with synchronous `enqueue()` state mutation and post-`dispose()` `TASK_EXEC_BLOCKED` guard), unconditionally re-checks `cancelling || this.isDisposed` after both `fs.realpath()` and optional `resolveEnv()` before `spawnFn`, caps live `stderr` tail retention at `MAX_STDERR_TAIL_BYTES = 16 * 1024` and `errorMessage` at `MAX_TASK_ERROR_CHARS = 2048` (verified via public `AddonTaskEvent` / `AddonTaskRecord` outputs), enforces `settled` idempotency, spawn-error recovery (`spawnFn` throws and `child.on('error')` with `pid === undefined`), post-commit `onTaskEvent` listener `try/catch` isolation, verifies both `win32` and POSIX default kill-tree paths in-memory via `targetPlatform`, `spawnFn`, and `processKillFn` with fake timers and zero host subprocesses, supports lazy `resolveEnv()` with queue-drain guards, exposes `cancelByAddon()`, and tears down cleanly on `dispose()`.
- [ ] `AddonHostService` blocks file-mutating tasks while `isGameActive(gameKey)` or `launchingGameKeys.has(gameKey)` is true (including synchronous re-check immediately before `taskRunner.enqueue()` across async lookups and `finally` release of `launchingGameKeys` on both resolution and rejection), blocks `onBeforeLaunch` while a mutating task for `gameKey` is active or queued (including when `gameRecord.addons` is empty), and defers background auto-updates (`syncRegistryAndAutoUpdate` / `runGuardedAutoUpdateForAddon`) whenever `taskRunner.hasTaskForAddon(addonId)` is `true` without cancelling the active task.
- [ ] Execute automated verification command: `pnpm run build:addons && pnpm --filter @yumeshelf/addons run typecheck && pnpm --filter @yumeshelf/addons run test:run && pnpm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts && pnpm run build:main`.

## Verification Command
```bash
pnpm run build:addons && pnpm --filter @yumeshelf/addons run typecheck && pnpm --filter @yumeshelf/addons run test:run && pnpm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts && pnpm run build:main
```
