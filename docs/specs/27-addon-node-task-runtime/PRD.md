# PRD: Node/TypeScript Task Runtime Seam and Config Interpolation Hardening

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`

## Problem Statement
YumeShelf `v3.0.0` ships a complete `strategy: 'task'` queue, `FloatingTaskDrawer`, `AddonTaskInputModal`, and `AddonCredentialVault`, but [`TaskRunnerService`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-runner.ts) currently spawns every `variant.entryPoint` directly via `spawn(executablePath, request.args, { shell: false })`. Because `.mjs` / `.cjs` / `.js` scripts cannot be directly executed with `shell: false` (especially on Windows), any cross-platform `strategy: 'task'` add-on (starting with the RPG Maker MV/MZ Pre-Translator in `docs/specs/28-addon-rpgm-pretranslator`, and future lightweight tools such as Ren'Py pre-translators) faces two bad options today:
1. Compile and ship 4 separate OS/arch native binaries (e.g., Rust) and re-implement HTTP/JSON/translation logic outside TypeScript, or
2. Ship ~50–90 MB Node.js SEA / Bun compiled binaries per OS/arch.

In addition, [`interpolateTaskArgs`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-parser.ts) and [`AddonSessionCoordinator.enqueueTask`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/session-coordinator.ts) do not accept `configSchema` defaults or register non-required `configSchema` keys as optional placeholders, causing `argsTemplate` placeholders referencing optional or default-valued `configSchema` keys to throw `TASK_INVALID_INPUT` when a game has not explicitly saved per-game settings yet; meanwhile, [`parseConfigSchema`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts) does not validate `configSchema` keys, `required` types, or `default` primitive bounds at manifest ingress.

## Solution
Introduce a first-class, opt-in `runtime?: 'native' | 'node'` task execution seam in `@yumeshelf/addons` backed by Electron's embedded Node runtime (`ELECTRON_RUN_AS_NODE=1`) via an injectable `nodeExecutablePath` host option, and harden `configSchema` ingress validation and argument interpolation:
1. **Manifest & Type Contract (`@yumeshelf/addons`):** Define `AddonTaskRuntime = 'native' | 'node'` and place `readonly runtime?: AddonTaskRuntime` exclusively on `TaskVariantAsset` (defaulting to `'native'` when omitted for 100% backward compatibility while preventing illegal compile-time `runtime` declarations on non-`task` variant types). Enforce fail-fast manifest validation in `parseAddonManifest`: reject top-level `runtime` alongside `variants[]`, reject orphan top-level `runtime` without an asset/`entryPoint` symmetrically across `source: 'local'` and `source: 'registry'`, reject `runtime` on non-`task` strategies, require a non-empty relative `entryPoint` ending in `.mjs`, `.cjs`, or `.js` whenever `runtime === 'node'` (even alongside `externalExecutable`), and harden `parseConfigSchema` (forbidden/duplicate keys, boolean `required`, finite primitive `default` without NUL bytes).
2. **Hardened Node Spawning, Env Isolation & Failure Observability (`TaskRunnerService`):** Accept injectable `nodeExecutablePath?: string` (defaulting to `process.execPath`) and `getBaseEnv?: () => Readonly<Record<string, string | undefined>>` (defaulting to `() => process.env`, symmetric with `AddonSessionCoordinatorOptions.getBaseEnv`) on `TaskRunnerServiceOptions`, and `runtime?: AddonTaskRuntime` on `TaskEnqueueRequest`. Guard synchronous cancellation/disposal at the top of `runActiveEntry`, extract the unified `entryPoint` + `externalExecutable` launch pipeline into a private `resolveLaunchTarget` helper returning a discriminated union (so `runActiveEntry` settles at one `if (!target.ok) { finalize(target.outcome); return; }` site): reject unknown `runtime` values (`TASK_EXEC_BLOCKED`), enforce pre- and post-`realpath` `.mjs`/`.cjs`/`.js` extension + `isStrictlyContained(addonDirReal, entryReal)` + `stat.isFile()` regular-file checks for `'node'` (and symmetric post-`realpath` `.bat`/`.cmd` rejection for `'native'`), short-circuit cancellation/disposal uniformly between `realpath` calls and immediately after both `realpath` and `fs.stat(entryReal)` awaits, preserve `externalExecutableSpec` validation for both `'native'` and `'node'`, instantiate `LineBufferedProgressParser` prior to spawning, register `child.on('error', ...)` and `child.on('close', ...)` before `child.stdout`/`child.stderr` listeners with `abortingOnError` guards, extract a shared side-effect-free `killChildProcessTree` helper (with pre-assigned `ActiveEntry.killPromise` deduplication, positive-integer PID validation, `try { await killer(child.pid); } catch` catching both sync throws and async rejections, and bounded sanitized `safeLog` warnings) delegated to by both `terminateActiveEntry` and `runActiveEntry`'s defensive outer `try/catch` guard (which always kills unsettled live `entry.child` with defensive `'close'`/`'error'` abort listeners before settling cancellation or failure), spawn `nodeExecutablePath` with `[entryReal, ...request.args]` (`shell: false`, `windowsHide: true`, POSIX process-group kill), route all task launches through a pure `buildSanitizedTaskEnv` helper evaluated alongside `request.env ?? this.getBaseEnv()` inside the spawn `try/catch` block (zero implicit `process.env` reads; fresh non-`undefined` clone; single-pass $O(E + R)$ per-entry case-insensitive shadow cleanup before assigning `resolvedEnv` entries; case-insensitive scrubbing of `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, and `ELECTRON_RUN_AS_NODE` after merging; `ELECTRON_RUN_AS_NODE = '1'` exclusively for `'node'` tasks), use `safeToString(err)` consistently across all `catch` sites in `task-runner.ts`, and emit a centralized lazy `safeLog(this.logger, 'warn', 'Task execution failed', ...)` entry in `finalize` with sanitized, length-bounded `causeCode`, `stack`, and cycle/depth-bounded `causeChain` via `extractSanitizedErrorDetails` while forwarding `cause`, `exitCode`, and `signal` from every failure path.
3. **`configSchema` Default & Optional Interpolation (`task-parser.ts` & `AddonSessionCoordinator`):** Extend `TaskInterpolationContext` with `readonly configSchema?: readonly AddonConfigField[]` in `packages/yume-addons/src/task-parser.ts`, apply a shared `isFinitePrimitive` guard across `actionInputs`, `addonSettings`, and `configSchema[].default`, fall through from `undefined`/non-finite `addonSettings` entries to `configSchema[].default` while preserving explicit `''`, `0`, and `false` overrides, and register non-required `configSchema` keys (excluding keys marked `required: true` in `action.inputSchema`) in `buildOptionalKeySet`. Keep `AddonSessionCoordinator.enqueueTask` thin by passing `configSchema: record.manifest.configSchema` to `interpolateTaskArgs` and forwarding `variant.runtime` to `this.taskRunner.enqueue`.
4. **Thin Electron Host Adapter (`src/main/`):** Add structural `taskSpawnFn?: TaskSpawnFn`, `taskKillTreeFn?: KillTreeFn`, and `getBaseEnv?: () => Readonly<Record<string, string | undefined>>` DI seams alongside `nodeExecutablePath?: string` on `AddonHostServiceOptions`, forward `nodeExecutablePath`, `taskSpawnFn`, `taskKillTreeFn`, and `getBaseEnv` into the default `new TaskRunnerService({ ... })` constructor, forward `getBaseEnv` into `new AddonSessionCoordinator({ ... })`, and pass `nodeExecutablePath: process.execPath` explicitly in [`src/main.ts`](file:///d:/Projects/YumeShelf/src/main.ts).

## User Stories
1. As a YumeShelf add-on author, I want to declare `"runtime": "node"` with `"entryPoint": "dist/cli.mjs"` on a single OS-independent `strategy: 'task'` variant, so that my TypeScript/JavaScript task add-on ships as a ~100–200 KB archive running identically on Windows, Linux, and macOS without native cross-compilation.
2. As a YumeShelf player, I want `strategy: 'task'` add-ons using `runtime: 'node'` to run seamlessly through the existing `FloatingTaskDrawer`, `AddonTaskInputModal`, `AddonCredentialVault`, and cancel/kill controls with zero external Node.js installation required.
3. As an add-on author using `configSchema` fields in `argsTemplate`, I want declared `default` values to apply automatically and optional unset fields to prune their preceding flag cleanly even before per-game settings are explicitly saved.

## Implementation Decisions
- **Package & Export Discipline (`AGENTS.md`):** Keep all manifest parsing, env scrubbing, Node task dispatch, and `configSchema` interpolation strictly headless inside `packages/yume-addons/src/` with zero `electron` or `src/` imports, `"sideEffects": false`, explicit named exports in [`packages/yume-addons/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts), and injectable `nodeExecutablePath` / `getBaseEnv` / `spawnFn` / `killTreeFn` / `IAddonFileSystem` / `targetPlatform` for MultiOS in-memory testability.
- **Manifest Schema & Precedence:**
  - Keep `AddonVariantAsset` unchanged and narrow `runtime` exclusively onto `TaskVariantAsset`:
    ```ts
    export type AddonTaskRuntime = 'native' | 'node';

    export type TaskVariantAsset = AddonVariantAsset & {
      readonly entryPoint?: string;
      readonly runtime?: AddonTaskRuntime;
    };
    ```
  - In `packages/yume-addons/src/manifest-parser.ts`:
    - Use a file-local `type ParsedVariantAsset = AddonVariantAsset & { readonly runtime?: AddonTaskRuntime };` for `parseVariantAsset` and `normalizedVariants`, validate optional `runtime` strictly against `'native' | 'node'` (`MANIFEST_INVALID` otherwise), and return `normalizedVariants as readonly TaskVariantAsset[]` only on `strategy === 'task'`.
    - Keep `hasTopLevelAsset` unchanged from existing logic (do NOT add `obj.runtime !== undefined` to `hasTopLevelAsset`, preserving strict `source: 'local'` vs. `source: 'registry'` symmetry) and enforce explicit top-level `obj.runtime` checks before variant normalization:
      ```ts
      const hasVariants = obj.variants !== undefined;
      const hasExplicitTopLevelAsset = obj.downloadUrl !== undefined || obj.sha256 !== undefined;
      const hasTopLevelAsset =
        hasExplicitTopLevelAsset ||
        (isLocal &&
          !hasVariants &&
          (obj.shimFiles !== undefined ||
            obj.shimTemplates !== undefined ||
            obj.entryPoint !== undefined));

      if (hasExplicitTopLevelAsset && hasVariants) {
        throw new AddonError(
          'MANIFEST_INVALID',
          'Manifest cannot specify both top-level downloadUrl/sha256 and variants[] simultaneously'
        );
      }
      if (obj.runtime !== undefined && hasVariants) {
        throw new AddonError(
          'MANIFEST_INVALID',
          'Manifest cannot specify top-level "runtime" alongside "variants[]"; declare "runtime" on individual variants'
        );
      }
      if (obj.runtime !== undefined && !hasTopLevelAsset) {
        if (strategy !== 'task') {
          throw new AddonError(
            'MANIFEST_INVALID',
            `Field "runtime" is only supported for strategy "task" (got strategy "${strategy}")`
          );
        }
        if (obj.runtime !== 'native' && obj.runtime !== 'node') {
          throw new AddonError(
            'MANIFEST_INVALID',
            `Invalid runtime "${String(obj.runtime)}" at manifest.runtime (expected "native" or "node")`
          );
        }
        throw new AddonError(
          'MANIFEST_INVALID',
          'Field "runtime" requires a variant asset or entryPoint'
        );
      }
      ```
    - Forward `runtime: obj.runtime` inside the `if (hasTopLevelAsset)` object passed to `parseVariantAsset`.
    - Reject any variant with `v.runtime !== undefined` for all strategies other than `'task'` (`MANIFEST_INVALID`).
    - When `strategy === 'task'` and `v.runtime === 'node'`: require non-empty `v.entryPoint` matching `/\.(?:mjs|cjs|js)$/i` (`MANIFEST_INVALID` otherwise), even when `externalExecutable` is declared. Note: `externalExecutable` MAY still be declared alongside `runtime: 'node'` if a Node wrapper orchestrates an external tool via `{{externalExe}}` / `YUMESHELF_EXTERNAL_EXE`, provided the Node wrapper itself has a valid `.mjs`/`.cjs`/`.js` `entryPoint`.
    - Harden `parseConfigSchema` to match `parseActionInputSchema`: reject `FORBIDDEN_KEYS.has(key)`, duplicate `key` (`seenKeys = new Set<string>()`), `obj.required !== undefined && typeof obj.required !== 'boolean'`, non-primitive or non-finite `obj.default` (`typeof obj.default === 'string' || typeof obj.default === 'boolean' || (typeof obj.default === 'number' && Number.isFinite(obj.default))`), and `typeof obj.default === 'string' && obj.default.includes('\0')` with `AddonError('MANIFEST_INVALID', ...)`.
- **Subprocess Spawning & Environment Scrubbing (`TaskRunnerService`):**
  - `ALLOWED_NODE_TASK_SCRIPT_EXT = /\.(?:mjs|cjs|js)$/i`
  - `SCRUBBED_NODE_ENV_KEYS = new Set(['NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'ELECTRON_RUN_AS_NODE'])`
  - Extend `TaskRunnerServiceOptions` with `nodeExecutablePath` and `getBaseEnv` (defaulting `this.getBaseEnv = options?.getBaseEnv ?? (() => process.env)`):
    ```ts
    export interface TaskRunnerServiceOptions {
      // ...existing options...
      readonly nodeExecutablePath?: string;
      readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;
    }
    ```
  - Guard synchronous cancellation/disposal immediately at the top of `runActiveEntry` (`if (entry.cancelling || this.isDisposed) { finalize({ status: 'cancelled' }); return; }`) before invoking `resolveLaunchTarget`.
  - Extract the unified `entryPoint` + `externalExecutable` launch resolution inside `TaskRunnerService` into a private helper method (`resolveLaunchTarget`) returning a discriminated union (`{ readonly ok: true; readonly runtime: AddonTaskRuntime; readonly spawnCommand: string; readonly spawnArgs: readonly string[]; readonly defaultCwd: string } | { readonly ok: false; readonly outcome: { status: 'cancelled' } | { status: 'failed'; errorCode?: AddonErrorCode; errorMessage: string; cause?: unknown } }`), keeping `runActiveEntry` concise with a single `if (!target.ok) { finalize(target.outcome); return; }` settlement point:
    - Validate `const runtime = request.runtime ?? 'native';` and if `runtime !== 'native' && runtime !== 'node'`, return `{ ok: false, outcome: { status: 'failed', errorCode: 'TASK_EXEC_BLOCKED', ... } }`.
    - When `runtime === 'node'`:
      - Require `typeof this.nodeExecutablePath === 'string' && this.nodeExecutablePath.trim().length > 0 && !this.nodeExecutablePath.includes('\0')` (else return failed outcome with `TASK_EXEC_BLOCKED`).
      - Require `typeof request.entryPoint === 'string' && request.entryPoint.trim().length > 0 && !request.entryPoint.includes('\0') && ALLOWED_NODE_TASK_SCRIPT_EXT.test(request.entryPoint)` before `realpath` (else return failed outcome with `TASK_EXEC_BLOCKED`).
    - Route both `'native'` (with `entryPoint`) and `'node'` through the shared `realpath` `try/catch` block, check `if (entry.cancelling || this.isDisposed)` between `await this.fs.realpath(request.addonDir)` and `await this.fs.realpath(candidate)` (avoiding a redundant second lookup on first-`realpath` cancellation) and immediately after `realpath(candidate)` resolves (before `isStrictlyContained` and `fs.stat`), forward `cause: err` on non-cancel `realpath` errors, and enforce `isStrictlyContained(addonDirReal, entryReal)` (`PATH_CONTAINMENT_VIOLATION` on escape). Inside the shared post-`realpath` block:
      - When `runtime === 'node'`: validate `ALLOWED_NODE_TASK_SCRIPT_EXT.test(entryReal)` (rejecting intra-`addonDir` symlinks with `TASK_EXEC_BLOCKED`), call `const entryStat = await this.fs.stat(entryReal)` (handling cancellation/disposal in `catch` identically to `realpath` and returning failed outcome with `TASK_EXEC_BLOCKED` and `cause: err` on non-cancel errors), immediately re-check `if (entry.cancelling || this.isDisposed)` after `stat` resolves, and reject `!entryStat.isFile()` with `errorCode: 'TASK_EXEC_BLOCKED'` (preventing a directory named `dist/cli.js` containing `package.json` from escaping via Node's CJS directory loader).
      - When `runtime === 'native'`: symmetrically check `if (BLOCKED_SCRIPT_EXT.test(entryReal))` and return failed outcome with `errorCode: 'TASK_EXEC_BLOCKED'`.
    - Keep the shared `externalExecutableSpec` required check and `validateExternalExecutablePath(...)` validation executing for BOTH `'native'` and `'node'` tasks (forwarding `cause: err` on validation failures).
    - Return `{ ok: true, runtime, spawnCommand: runtime === 'node' ? this.nodeExecutablePath.trim() : entryReal, spawnArgs: runtime === 'node' ? [entryReal, ...request.args] : request.args, defaultCwd: addonDirReal }`.
  - Extract a module-private pure helper `buildSanitizedTaskEnv(baseEnv: Readonly<Record<string, string | undefined>>, resolvedEnv: Readonly<Record<string, string>> | undefined, runtime: AddonTaskRuntime): NodeJS.ProcessEnv` inside `task-runner.ts` with zero implicit global `process.env` reads. Evaluate `const baseEnv = request.env ?? this.getBaseEnv();` and `buildSanitizedTaskEnv(baseEnv, resolvedEnv, runtime)` **inside** the `try { ... } catch (err) { finalize({ status: 'failed', errorCode: isAddonError(err) ? err.code : 'TASK_EXEC_BLOCKED', errorMessage: err instanceof Error ? err.message : safeToString(err), cause: err }); return; }` block wrapping `this.spawnFn` (so a throwing `getBaseEnv()` cannot leave `this.active` locked or deadlock the FIFO queue). Inside `buildSanitizedTaskEnv`: construct a fresh non-`undefined` clone seeded from `{ ...baseEnv }` (never mutating caller objects), maintain a single-pass $O(E + R)$ `Map<string, string>` (`upperToActualKey`) initialized from `Object.keys(sanitized)` so each `[key, value]` entry in `resolvedEnv` deletes any prior case-insensitively shadowed key in `sanitized` immediately before assigning `sanitized[key] = value` and updating `upperToActualKey` (preventing Windows case-insensitive environment block collisions from both `baseEnv` and colliding keys inside `resolvedEnv`), delete every key whose `.toUpperCase()` is in `SCRUBBED_NODE_ENV_KEYS` after merging (blocking Windows mixed-case keys like `Node_Options` and any `resolvedEnv` override), and set `ELECTRON_RUN_AS_NODE = '1'` last exclusively when `runtime === 'node'`.
  - **Shared Side-Effect-Free `killChildProcessTree` & Post-Spawn Outer `try/catch` Cleanup (`task-runner.ts`):**
    - Add `killPromise?: Promise<void>;` to `ActiveEntry` and extract a private `killChildProcessTree` helper shared by both `terminateActiveEntry` and `runActiveEntry`'s outer `catch` block, so post-spawn error cleanup NEVER calls `terminateActiveEntry(entry)` (which mutates `entry.cancelling = true` and emits a spurious `{ status: 'running', cancelling: true }` event) and catches BOTH synchronous throws and asynchronous rejections from `KillTreeFn` (`(pid: number) => Promise<void> | void`) while closing synchronous re-entrancy via pre-assigned `entry.killPromise`, validating positive-integer PIDs, and bounding logged `error` length via `truncateHead(..., MAX_TASK_ERROR_CHARS)`:
      ```ts
      // On ActiveEntry (packages/yume-addons/src/task-runner.ts):
      //   killPromise?: Promise<void>;

      private killChildProcessTree(
        entry: ActiveEntry,
        failureLogMessage = 'Task killTreeFn threw during cancellation'
      ): Promise<void> {
        if (entry.killPromise) {
          return entry.killPromise;
        }
        const child = entry.child;
        if (!child || child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve();
        }

        let resolveKill!: () => void;
        const run = new Promise<void>((resolve) => {
          resolveKill = resolve;
        });
        entry.killPromise = run;

        void (async () => {
          try {
            if (typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0) {
              const killer =
                this.customKillTreeFn ??
                createDefaultKillTreeFn(
                  {
                    targetPlatform: this.targetPlatform,
                    spawnFn: this.spawnFn,
                    processKillFn: this.processKillFn,
                    gracefulShutdownTimeoutMs: this.gracefulShutdownTimeoutMs,
                  },
                  () => entry.exitAbortController.signal
                );
              try {
                await killer(child.pid);
              } catch (killErr) {
                safeLog(this.logger, 'warn', failureLogMessage, () => {
                  const sanitize = (text: string) => this.sanitizeText(text, entry);
                  return {
                    operation: 'task.killTree',
                    taskId: entry.record.taskId,
                    addonId: entry.record.addonId,
                    actionId: entry.record.actionId,
                    gameKey: entry.record.gameKey,
                    timestamp: this.nowFn(),
                    error: truncateHead(
                      sanitize(
                        killErr instanceof Error ? killErr.message : safeToString(killErr)
                      ),
                      MAX_TASK_ERROR_CHARS
                    ),
                    ...extractSanitizedErrorDetails(killErr, sanitize),
                  };
                });
              }
            } else {
              try {
                child.kill('SIGKILL');
              } catch {
                // Best-effort kill when pid is unavailable or invalid
              }
            }
          } finally {
            if (entry.killPromise === run) {
              entry.killPromise = undefined;
            }
            resolveKill();
          }
        })();

        return run;
      }
      ```
      Update `terminateActiveEntry(entry)` (`packages/yume-addons/src/task-runner.ts:511-552`) to retain its `entry.cancelling = true` transition and `{ cancelling: true }` event emission, then delegate lines 527–551 to `await this.killChildProcessTree(entry, 'Task killTreeFn threw during cancellation');`.
    - Construct `new LineBufferedProgressParser(...)` **before** invoking `this.spawnFn(...)` (so invalid `progressRegex` fails prior to spawning any OS process), declare `let abortingOnError = false;` inside `runActiveEntry`, guard `applyProgressUpdates` with `if (entry.settled || abortingOnError || updates.length === 0) { return; }`, and after setting `entry.child = child;` and initializing `stderrTail`, `appendStderr`, `applyProgressUpdates`, and `flushStdout`, register `child.on('error', ...)` and `child.on('close', ...)` **before** attaching `child.stdout` (`on('data')`, `once('end')`, `once('close')`) and `child.stderr` (`on('data')`) listeners, prepending `if (abortingOnError) { entry.exitAbortController.abort(); return; }` to both `child.on('error', ...)` and `child.on('close', ...)`.
    - Wrap the body of `runActiveEntry` (after `finalize` is defined) in a defensive outer `try { ... } catch (err)` guard that NEVER short-circuits on `entry.cancelling || this.isDisposed` before checking for an unsettled live `entry.child`, attaches defensive `'close'` and `'error'` abort listeners in separate `try/catch` blocks, clears any pending throttle timer, awaits `killChildProcessTree`, and settles via the unified post-kill cancellation/failure check:
      ```ts
      } catch (err) {
        if (
          !entry.settled &&
          entry.child &&
          entry.child.exitCode === null &&
          entry.child.signalCode === null
        ) {
          abortingOnError = true;
          this.clearThrottleTimer(entry);
          try {
            entry.child.once?.('close', () => entry.exitAbortController.abort());
          } catch {
            // Ignore broken EventEmitter handles during error cleanup
          }
          try {
            entry.child.on?.('error', () => entry.exitAbortController.abort());
          } catch {
            // Ignore broken EventEmitter handles during error cleanup
          }
          await this.killChildProcessTree(
            entry,
            'Task killTreeFn threw during post-spawn error cleanup'
          );
        }
        if (!entry.settled) {
          if (entry.cancelling || this.isDisposed) {
            finalize({ status: 'cancelled' });
            return;
          }
          finalize({
            status: 'failed',
            errorCode: isAddonError(err) ? err.code : 'TASK_EXEC_BLOCKED',
            errorMessage: err instanceof Error ? err.message : safeToString(err),
            cause: err,
          });
        }
      }
      ```
  - **Centralized Structured Failure Logging & Error-Chain Sanitization (`task-runner.ts`):** Harden `getErrCode` against own `{ code: undefined }` / `{ code: null }` / `{ code: '' }` properties and hostile getters, use `safeToString(err)` consistently across all remaining `catch (err)` sites in `task-runner.ts` (`validateExternalExecutablePath`, `fs.realpath`, `request.resolveEnv`, and `emitEvent` listener catches) instead of `String(err)`, and add module-private `safeToString`, `truncateHead`, and `extractSanitizedErrorDetails` (`MAX_TASK_STACK_CHARS = 4096`, `MAX_TASK_ERROR_CHARS = 2048` for `causeCode` and each `causeChain` entry, `maxDepth = 5`, cycle-safe `seen`, sanitizing FIRST via `this.sanitizeText(..., entry)` before truncating and never passing raw `Error` instances into `safeLog` metadata):
    ```ts
    const MAX_TASK_STACK_CHARS = 4096;

    function safeToString(value: unknown): string {
      try {
        return String(value);
      } catch {
        return '[Unstringifiable]';
      }
    }

    function truncateHead(text: string, maxChars: number): string {
      return text.length > maxChars ? text.slice(0, maxChars) : text;
    }

    function getErrCode(err: unknown): string | undefined {
      if (typeof err !== 'object' || err === null) {
        return undefined;
      }
      try {
        const code = (err as { code?: unknown }).code;
        if (typeof code === 'string') {
          return code.length > 0 ? code : undefined;
        }
        if (typeof code === 'number' && Number.isFinite(code)) {
          return String(code);
        }
      } catch {
        // Ignore hostile getters on caught error objects
      }
      return undefined;
    }

    function extractSanitizedErrorDetails(
      err: unknown,
      sanitize: (text: string) => string,
      maxDepth = 5
    ): {
      readonly causeCode?: string;
      readonly stack?: string;
      readonly causeChain?: readonly string[];
    } {
      if (!(err instanceof Error)) {
        return {};
      }
      const rawCode = !isAddonError(err) ? getErrCode(err) : undefined;
      const causeCode =
        rawCode !== undefined ? truncateHead(sanitize(rawCode), MAX_TASK_ERROR_CHARS) : undefined;

      let stack: string | undefined;
      try {
        if (typeof err.stack === 'string' && err.stack.length > 0) {
          stack = truncateHead(sanitize(err.stack), MAX_TASK_STACK_CHARS);
        }
      } catch {
        // Ignore hostile stack getter
      }

      const causes: string[] = [];
      const seen = new Set<unknown>([err]);
      let current: unknown;
      try {
        current = (err as { cause?: unknown }).cause;
      } catch {
        current = undefined;
      }
      let depth = 0;
      while (current !== undefined && current !== null && depth < maxDepth && !seen.has(current)) {
        seen.add(current);
        let msg: string;
        if (current instanceof Error) {
          let name = 'Error';
          let message = '';
          try {
            name = safeToString(current.name);
            message = safeToString(current.message);
          } catch {
            // Fallback to defaults if getters throw
          }
          const innerCode = !isAddonError(current) ? getErrCode(current) : undefined;
          const codeSuffix =
            innerCode !== undefined && !message.includes(innerCode) ? ` [${innerCode}]` : '';
          msg = `${name}: ${message}${codeSuffix}`;
        } else {
          msg = safeToString(current);
        }
        causes.push(truncateHead(sanitize(msg), MAX_TASK_ERROR_CHARS));
        if (current instanceof Error) {
          try {
            current = (current as { cause?: unknown }).cause;
          } catch {
            current = undefined;
          }
        } else {
          current = undefined;
        }
        depth += 1;
      }
      return {
        ...(causeCode !== undefined ? { causeCode } : {}),
        ...(stack !== undefined ? { stack } : {}),
        ...(causes.length > 0 ? { causeChain: causes } : {}),
      };
    }
    ```
  - Extend `finalize`'s `failed` outcome union in `runActiveEntry` with optional `cause?: unknown`, `exitCode?: number | null`, and `signal?: NodeJS.Signals | null`, forward `cause: err` at every exception capture site in `resolveLaunchTarget` and `runActiveEntry` (`fs.realpath`, `fs.stat(entryReal)`, both `validateExternalExecutablePath` catches, `request.resolveEnv()`, spawn `try/catch`, `child.on('error')`, and outer `try/catch`) and forward `exitCode: code, signal` in `child.on('close')`, and emit a centralized lazy warning via `safeLog(this.logger, 'warn', 'Task execution failed', ...)` immediately after `this.recordRecent(terminal)` and before `this.emitEvent(...)`:
    ```ts
    this.recordRecent(terminal);
    if (outcome.status === 'failed' && terminal.status === 'failed') {
      const failedTerminal = terminal;
      safeLog(this.logger, 'warn', 'Task execution failed', () => {
        const sanitize = (text: string) => this.sanitizeText(text, entry);
        const runtimeLabel = sanitize(safeToString(request.runtime ?? 'native'));
        const errDetails = extractSanitizedErrorDetails(outcome.cause, sanitize);
        return {
          operation: 'task.run',
          taskId: failedTerminal.taskId,
          addonId: failedTerminal.addonId,
          actionId: failedTerminal.actionId,
          gameKey: failedTerminal.gameKey,
          runtime: runtimeLabel,
          finishedAt: failedTerminal.finishedAt,
          ...(failedTerminal.errorCode !== undefined
            ? { errorCode: failedTerminal.errorCode }
            : {}),
          ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
          ...(outcome.signal !== undefined ? { signal: outcome.signal } : {}),
          error: failedTerminal.errorMessage,
          ...errDetails,
        };
      });
    }
    this.emitEvent({ seq: terminal.seq, task: terminal }, entry);
    ```
  - Preserve all existing `TaskRunnerService` guarantees: `shell: false`, `windowsHide: true`, `stdio: ['ignore', 'pipe', 'pipe']`, POSIX `detached: true` + `-pid` tree kill, `createSecretRedactor`, `LineBufferedProgressParser`, and `AbortController` / cancellation re-checks after every `await`.
- **`configSchema` Default & Optional Key Resolution (`task-parser.ts` & `AddonSessionCoordinator`):**
  - Extend `TaskInterpolationContext` in `packages/yume-addons/src/task-parser.ts`:
    ```ts
    export interface TaskInterpolationContext {
      readonly builtIns: TaskInterpolationBuiltIns;
      readonly actionInputs?: Readonly<Record<string, TaskActionInputValue | undefined>>;
      readonly addonSettings?: Readonly<Record<string, TaskActionInputValue | undefined>>;
      readonly inputSchema?: readonly AddonActionInputField[];
      readonly configSchema?: readonly AddonConfigField[];
      readonly optionalKeys?: ReadonlySet<string> | readonly string[];
    }
    ```
  - Share a single `isFinitePrimitive(value: unknown): value is TaskActionInputValue` helper (`typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))`) across `actionInputs`, `addonSettings`, and `configSchema[].default`.
  - In `buildOptionalKeySet(context)`: collect `requiredInputKeys` (`inputSchema` entries where `field.required === true`), add non-required `inputSchema` keys, add non-required `configSchema` keys where `!FORBIDDEN_KEYS.has(field.key) && !requiredInputKeys.has(field.key)`, and merge any explicit `context.optionalKeys`.
  - In `resolvePlaceholderValue`: enforce strict precedence `builtIns > actionInputs > addonSettings > configSchema.default`, returning `{ found: true, value: String(v) }` from `actionInputs` / `addonSettings` ONLY when `Object.hasOwn(..., key)` AND `isFinitePrimitive(v)` holds, otherwise falling through to finite-primitive `configSchema[].default` (skipping `FORBIDDEN_KEYS`):
    ```ts
    if (context.addonSettings && Object.hasOwn(context.addonSettings, key)) {
      const v = context.addonSettings[key];
      if (isFinitePrimitive(v)) {
        return { found: true, value: String(v) };
      }
    }
    if (context.configSchema) {
      const field = context.configSchema.find(
        (entry) => entry.key === key && !FORBIDDEN_KEYS.has(entry.key)
      );
      if (field && isFinitePrimitive(field.default)) {
        return { found: true, value: String(field.default) };
      }
    }
    ```
    This preserves explicit saved `''`, `0`, and `false` on `addonSettings` over `configSchema[].default` (so `''` prunes optional flags cleanly and `0`/`false` interpolate `'0'`/`'false'`), while `{ key: undefined }`, `{ key: Number.NaN }`, or malformed non-primitive entries fall through cleanly to `configSchema[].default`.
  - In `AddonSessionCoordinator.enqueueTask`, pass `configSchema: record.manifest.configSchema` alongside `addonSettings: gameAddonCfg?.settings` and `inputSchema: action.inputSchema` to `interpolateTaskArgs`, and pass `...(variant?.runtime !== undefined ? { runtime: variant.runtime } : {})` to `this.taskRunner.enqueue`.
- **Electron Host Wiring (`src/main/addons/addon-host-service.ts` & `src/main.ts`):**
  - Import `type KillTreeFn` and `type TaskSpawnFn` from `@yumeshelf/addons`, add `readonly taskSpawnFn?: TaskSpawnFn;`, `readonly taskKillTreeFn?: KillTreeFn;`, `readonly getBaseEnv?: () => Readonly<Record<string, string | undefined>>;`, and `readonly nodeExecutablePath?: string;` to `AddonHostServiceOptions`, forward `nodeExecutablePath`, `taskSpawnFn`, `taskKillTreeFn`, and `getBaseEnv` into the default `new TaskRunnerService({ ... })` constructor, and forward `getBaseEnv` into `new AddonSessionCoordinator({ ... })`.
  - Pass `nodeExecutablePath: process.execPath` when constructing `AddonHostService` in `src/main.ts`.
- **Release & Versioning:** Add `.changes/27-addon-node-task-runtime.md` with `bump: minor` (additive capability enabling `minAppVersion: "3.1.0"` Node-runtime task add-ons).

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  1. `AddonManifest` (`strategy: 'task'`) accepts optional `runtime: 'native' | 'node'` on `TaskVariantAsset` (and top-level single-variant task manifests); `parseConfigSchema` enforces strict key, boolean `required`, and finite-primitive/non-NUL `default` validation at ingress; `TaskRunnerService` spawns `nodeExecutablePath` with `[entryReal, ...args]` and `ELECTRON_RUN_AS_NODE=1` when `runtime === 'node'`, validates post-`realpath` extensions and `stat.isFile()`, and scrubs `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, and `ELECTRON_RUN_AS_NODE` from materialized task environments.
  2. `interpolateTaskArgs` (`TaskInterpolationContext.configSchema`) and `AddonSessionCoordinator.enqueueTask` now resolve finite-primitive `configSchema` `default` values beneath per-game `addonSettings` (falling through on `undefined`/non-finite entries while preserving `''`/`0`/`false` overrides) and treat non-required `configSchema` keys (not marked `required: true` in `action.inputSchema`) as optional during flag pruning.

## Testing Decisions
- **Headless Package Contract Tests (`packages/yume-addons/tests/`):** Import exclusively from `../dist/index.js`, covering:
  - `manifest-parser.test.ts`: `runtime: 'node'` valid/invalid extensions (including uppercase `.MJS`/`.CJS`/`.JS` and normalized `manifest.variants[0].runtime` output assertions for `'node'`, `'native'`, and `undefined` across `variants[]` and top-level `source: 'registry'` / `'local'` manifests), both `runtime: 'node'` and `runtime: 'native'` rejection on non-`task` strategies, top-level vs. `variants[]` conflict rejection, `source: 'local'` vs. `source: 'registry'` orphan `runtime` symmetry, `externalExecutable` + `runtime: 'node'` boundary cases, `parseConfigSchema` ingress validation (duplicate/forbidden keys, boolean `required`, valid `''`/`0`/`false` defaults surviving intact, and rejection of non-primitive/non-finite/NUL `default`), plus a new compile-time `function _typeContractChecks(): void { ... } void _typeContractChecks;` block (importing `AddonTaskRuntime`, `AddonVariantAsset`, `ShimVariantAsset`, `CompanionVariantAsset`, `CompositeVariantAsset`, and `TaskVariantAsset` exclusively from `../dist/index.js`) verifying `TaskVariantAsset` accepts `'native' | 'node'`, enforces `readonly` on `TaskVariantAsset.runtime`, and fails `@ts-expect-error` on `AddonVariantAsset`, `ShimVariantAsset`, `CompanionVariantAsset`, `CompositeVariantAsset`, and invalid literals.
  - `task-runner.test.ts`: split cleanly across `01.2` ($S$ lifecycle/observability hardening: prototype-safe `firstRealpathEntered` cancellation short-circuit asserting `realpathCalls === 1`, centralized structured `'Task execution failed'` logger spy assertions with deterministic `nowFn: () => 1_700_000_000_123` and `redactOutput` covering pre-`resolveEnv` `realpath` `EACCES` with `causeCode: 'EACCES'` and `<USER_DIR>`, post-`resolveEnv` throwing `spawnFn` with explicit `env: {}` and URL-encodable `'sk-live+key/999'` secret verifying cyclic/7-deep/unstringifiable `causeChain` bounds, inner `[EACCES]` code surfacing, `AddonError` omitting `causeCode`, and raw + `encodeURIComponent` secret redaction across `error`/`stack`/`causeChain`, post-`resolveEnv` non-zero `close(1, null)` verifying `exitCode: 1` and `signal: null`, and non-blocking throwing `logger.warn` isolation; plus outer `try/catch` and `killChildProcessTree` cleanup tests covering pre-spawn `LineBufferedProgressParser` invalid regex `progressRegex: '['` with per-task `args` tracking `['--bad-regex']` vs. `['--next-ok']` and bundled-frame `redactOutput` `/RegExp|LineBufferedProgressParser/gi` -> `'<REDACTED_FRAME>'`, and post-spawn `child.stdout`/`child.stderr` listener attachment throws on mock child `pid: 7200` embedding raw + `encodeURIComponent` `'sk-post-spawn+secret/1'` and `C:\Users\alice\...` across sub-cases **(a)** racing `'error'` and `'close'` during kill preserving `'failed'` with zero `cancelling: true` events and original error/stack redaction, **(b)** both async-rejecting and sync-throwing `killTreeFn` with a `setImmediate` turn asserting zero `unhandledRejection` events, both `'Task killTreeFn threw during post-spawn error cleanup'` with `timestamp` and `'Task execution failed'` redacted warnings, `'failed'` status, and FIFO queue advancement, and **(c)** `cancel`/`dispose` racing inside `spawnFn` still calling `killTreeFn(7200)` once and settling `'cancelled'`) and `01.3` ($B$ `runtime: 'node'` + env scrubbing: mock `spawnFn` across `win32`/`linux`/`darwin` including default `nodeExecutablePath` fallback to `process.execPath` and `.trim()` normalization, env scrubbing of mixed-case `Node_Options` / `NODE_EXTRA_CA_CERTS` / `ELECTRON_RUN_AS_NODE` via retained `baseEnvFixture` passed through injected `getBaseEnv` with `process.env` untouched and retained `baseEnvFixture`/`requestEnvFixture`/`resolvedEnvFixture` snapshots unmutated, throwing `getBaseEnv()` spawn `try/catch` guard for plain `Error` and `AddonError` + redacted `causeChain` logging + FIFO queue advancement, post-merge `request.resolveEnv()` adversarial scrubbing + Windows case-insensitive `resolvedEnv` shadowing cleanup across `'node'` and `'native'`, unknown `runtime` rejection with sanitized `meta.runtime` assertion, containment escape `PATH_CONTAINMENT_VIOLATION`, post-`realpath` intra-`addonDir` symlink and `dist/cli.js` directory rejection, `fs.stat(entryReal)` non-cancel `EACCES` error asserting `TASK_EXEC_BLOCKED`, FIFO advancement, and full logger metadata `runtime: 'node'`/`causeCode: 'EACCES'`/`finishedAt`/`<USER_DIR>`, disambiguated `secondRealpathEntered` (`realpathCalls === 2`, `statCalls === 0`) and pending `fs.stat(entryReal)` (`statEntered`, `statCalls === 1`, reject + resolve-to-directory) cancel/dispose races, `runtime: 'node'` with `entryPoint: undefined` alongside valid `externalExecutablePath` (`TASK_EXEC_BLOCKED`), whitespace/NUL `nodeExecutablePath` & `entryPoint` rejection, `externalExecutableSpec` parity on `runtime: 'node'`, plus a deterministic bounded (`{ timeout: 15_000 }`) real `.mjs` subprocess test using `fsPromises.mkdtemp`, real `NodeAddonFileSystem`, `gracefulShutdownTimeoutMs: 500`, injected `getBaseEnv` with nonexistent `NODE_OPTIONS`/`NODE_EXTRA_CA_CERTS`, whitespace/shell-metacharacter `process.argv.slice(2)` preservation `['--flag', 'value with spaces', '--expr', 'a&b|c']`, single concrete `json-stream` progress line + natural EOF exit, live cancellation with both `readyDeferred` and `terminalDeferred` wired inside a single pre-`enqueue` `runner.onTaskEvent(...)` subscription, and `try/finally` `runner.dispose()` + retrying `fsPromises.rm`).
  - `task-parser.test.ts`: `TaskInterpolationContext.configSchema` default resolution, optional flag pruning, `inputSchema.required` override protection, explicit `''`/`0`/`false` overrides vs. `undefined`/`NaN`/non-primitive fallthrough (across both `actionInputs` and `addonSettings`), and full 4-tier precedence `builtIns > actionInputs > addonSettings > configSchema.default`.
  - `session-coordinator.test.ts`: `runtime: 'node'` and `configSchema` forwarding through `enqueueTask` wired to a real `TaskRunnerService` (`nodeExecutablePath` + mock `spawnFn` synchronized via deferred promises / `onTaskEvent`, with `await taskRunner.dispose()` in `finally`).
  - `exports-smoke.test.ts` continues running unmodified under `pnpm --filter @yumeshelf/addons test` to verify ESM/CJS runtime export parity.
- **Host Integration Tests (`src/main/addons/addon-host-service.test.ts`):** Construct `AddonHostService` (via `createMemoryHarness` spreading `overrides`, **without** overriding `options.taskRunner`) with a real session-memory `AddonCredentialVault`, `{ nodeExecutablePath, taskSpawnFn, taskKillTreeFn: vi.fn(), getBaseEnv, logger: { warn: warnSpy } }`, `createMockTaskChild` (`PassThrough` stdout/stderr), and `progressFormat: 'json-stream'` so tests prove `AddonHostService`'s default `TaskRunnerService` and `AddonSessionCoordinator` forward `nodeExecutablePath`, `taskSpawnFn`, `taskKillTreeFn`, and `getBaseEnv`, execute `runtime: 'node'` with `ELECTRON_RUN_AS_NODE='1'` while scrubbing inherited `Node_Options`/`NODE_EXTRA_CA_CERTS`/`ELECTRON_RUN_AS_NODE` (`process.env` untouched), enforce optional vs. required (`CREDENTIAL_MISSING`) credentials, positively redact a `>= 4`-character secret (`'sk-host-secret-9999'`) into `[REDACTED]` across both `running` stdout progress and non-zero `close(1, null)` stderr failure (alongside a clean `close(0, null)` completion case and isolated `warnSpy` assertions verifying structured `'Task execution failed'` metadata with `operation: 'task.run'`, `runtime: 'node'`, `exitCode: 1`, `signal: null`, `finishedAt: 1_700_000_000_000`, `'[REDACTED]'` + `'<USER_DIR>'`, and zero `'sk-host-secret-9999'` / `'alice'` leakage), interpolate `configSchema` defaults/optionals deterministically in-memory, and verify live `service.cancelAddonTask(task.taskId)` invokes the injected `taskKillTreeFn` once with `child.pid`, returns `true`, emits terminal `status: 'cancelled'`, and clears `service.listAddonTasks().active` to `null`.

## Out of Scope
- Implementing the RPG Maker MV/MZ Pre-Translator itself (covered in downstream `docs/specs/28-addon-rpgm-pretranslator`).
- `runtime: 'node'` for `strategy: 'companion'` or `strategy: 'composite'` (can reuse the same pattern in a future epic if a Node companion is ever needed; YAGNI for now).
- Renderer UI changes (`AddonsGameTab`, `AddonTaskInputModal`, `FloatingTaskDrawer`, and `AddonCredentialsSection` already support `strategy: 'task'` without changes).

## Tickets
- `01.1` — Manifest `runtime` Contract, `parseConfigSchema` Hardening & `configSchema` Interpolation (`tickets/01.1-manifest-runtime-and-config-interpolation.md`) — *Blocked by: None (parallel with `01.2`)*
- `01.2` — Tidy First ($S$): Refactor `TaskRunnerService` Launch Resolution, Kill-Tree Cleanup & Structured Failure Observability (`tickets/01.2-task-runner-lifecycle-hardening.md`) — *Blocked by: None (parallel with `01.1`)*
- `01.3` — Implement `runtime: 'node'` Spawning, Env Scrubbing, `AddonSessionCoordinator` Wiring & Real Subprocess Tests (`tickets/01.3-node-task-runtime-and-coordinator.md`) — *Blocked by: `01.1`, `01.2`*
- `02` — Wire Electron `nodeExecutablePath` in `AddonHostService` / `src/main.ts` & MultiOS Verification (`tickets/02-electron-host-wiring-and-multios-tests.md`) — *Blocked by: `01.3`*

**Critical Path:** `01.2 -> 01.3 -> 02` (`01.1` runs in parallel with `01.2`).
