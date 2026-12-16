# 01 — Extract `SentRequestsStore` to `@yumeshelf/addons`

## Epic
PRD: Add-on Host Headless Extraction

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Headless `SentRequestsStore` in `@yumeshelf/addons`**:
  - **Files:** **[NEW]** [`packages/yume-addons/src/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/sent-requests-store.ts) (Replaces: [`src/main/addons/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/src/main/addons/sent-requests-store.ts)), **[MODIFY]** [`packages/yume-addons/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Replace `src/main/addons/sent-requests-store.ts` with a self-contained, Electron-free, `src/`-free implementation backed by `IAddonFileSystem` (defaulting to `new NodeAddonFileSystem()`) and `AddonLogger` (defaulting to `NOOP_LOGGER`, routing warnings through `safeLog(this.logger, 'warn', ...)` with zero direct `console.*` calls), preserving exact `sent-requests.json` schema (`SENT_REQUESTS_SCHEMA_VERSION = 1`), field length caps, prototype-pollution key checks (`__proto__`, `constructor`, `prototype`), serialized mutation queue, atomic write (`fs.writeFileAtomic`), corrupt-file quarantine using a per-instance monotonic sequence suffix (`private quarantineSequence = 0;`) producing ``${this.filePath}.corrupt.${this.nowFn()}.${++this.quarantineSequence}`` wrapped in `try/catch (err)` (on rename failure, emit `safeLog(this.logger, 'warn', '[ADDONS][SENT_REQUESTS] Failed to quarantine corrupt sent-requests.json', () => ({ filePath: this.filePath, corruptPath, error: err }))`, skip the success quarantine warning, and still reset cleanly to `{ schemaVersion: SENT_REQUESTS_SCHEMA_VERSION, requests: [] }`), future-schema rejection (`schemaVersion > 1`), `validateHttpOrHttpsUrl`, `buildGitHubSearchIssueUrl`, and `buildGitHubDraftIssueUrl`.
  - In `SentRequestsStore.persistEnvelope`, call `await this.fs.mkdir(dirnameCrossPlatform(this.filePath), { recursive: true })` (importing `dirnameCrossPlatform` from `./path-utils.js`) immediately before `await this.fs.writeFileAtomic(this.filePath, JSON.stringify(envelope, null, 2))` so cold-start writes into a not-yet-created parent directory succeed on both `NodeAddonFileSystem` and `InMemoryAddonFileSystem`.
  - Export all public constants, functions, types, and `SentRequestsStore` explicitly from `packages/yume-addons/src/index.ts` (no `export *`).
  ```ts
  export interface SentRequestsStoreOptions {
    readonly filePath: string;
    readonly fs?: IAddonFileSystem;
    readonly nowFn?: () => number;
    readonly idGenerator?: () => string;
    readonly logger?: AddonLogger;
  }
  ```
- [x] 2. **In-Memory Unit Tests & Dual-Format Export Smoke**:
  - **Files:** **[NEW]** [`packages/yume-addons/tests/sent-requests-store.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/sent-requests-store.test.ts), **[MODIFY]** [`packages/yume-addons/tests/exports-smoke.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/exports-smoke.test.ts)
  - Import all tested classes, functions, constants, and types exclusively from `../dist/index.js` (no deep `../src/*` imports) to enforce public entrypoint contract parity.
  - Add in-memory tests over `InMemoryAddonFileSystem` covering cold-start `ENOENT`, `create()` succeeding when the parent directory of `filePath` does not yet exist (both POSIX `/missing/nested/sent-requests.json` and Windows `C:/missing/nested/sent-requests.json` paths), concurrent serialized `create()` writes, `updateIssueUrl()` (set and clear `null`), `delete()`, corrupt JSON and prototype-pollution quarantine (including two consecutive corrupt-file loads under a constant `nowFn` creating two distinct `.corrupt.` quarantine files without overwriting the first, and a negative test where `fs.rename` rejects with `EACCES`/`EPERM` asserting `store.list()` resolves cleanly to `[]` and emits a warning containing the raw `Error` object via the injected `logger.warn`), `schemaVersion > 1` rejection, URL/length validation errors, and `URLSearchParams` encoding for GitHub search/draft URLs on Windows and POSIX file paths.
  - Add a non-invoked compile-time type-contract check function (`function _typeContractChecks(): void { ... }`, never called at runtime, verified by `tsc --noEmit -p tsconfig.test.json`) with `// @ts-expect-error` assertions verifying excess property rejection (e.g., `unknownExtra: true`) and required option enforcement (omitting `filePath`) on `SentRequestsStoreOptions`.
  - Assert `SentRequestsStore`, `validateHttpOrHttpsUrl`, `buildGitHubSearchIssueUrl`, `buildGitHubDraftIssueUrl`, and `SENT_REQUESTS_SCHEMA_VERSION` exist in both ESM and CJS builds in `exports-smoke.test.ts`.
- [x] 3. **Decommission Main-Process Duplicate & Rewire Callers**:
  - **Files:** **[DELETE]** [`src/main/addons/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/src/main/addons/sent-requests-store.ts), **[MODIFY]** [`src/main/addons/addon-host-service.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts), **[MODIFY]** [`src/main/ipc/controllers/addons.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), **[MODIFY]** [`src/main/addons/addon-host-service.test.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts), **[MODIFY]** [`src/main/ipc/controllers/addons.controller.test.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts)
  - Delete `src/main/addons/sent-requests-store.ts` and switch all imports to `@yumeshelf/addons`.
  - In `AddonHostService` constructor, pass `fs: this.fs` and `logger: this.logger` to `new SentRequestsStore({ filePath: ... })` (using POSIX/cross-platform path join on `this.addonsDir`), preserving OS user-data path resolution in `src/main/`.
  - In `src/main/addons/addon-host-service.test.ts` (`createMemoryHarness`), pass `fs: memFs` directly to `SentRequestsStore` instead of the `fsPromises` wrapper shim.
  - In `src/main/addons/addon-host-service.test.ts` (standalone `SentRequestsStore` integration test around line 1573), pass `logger: createSanitizedAddonLogger()` to `new SentRequestsStore({ filePath, nowFn, idGenerator, logger: createSanitizedAddonLogger() })` so `expect(warnSpy).toHaveBeenCalled()` at line 1669 continues verifying sanitized quarantine logging without forcing `SentRequestsStore` to call ambient `console.warn`.

## Acceptance Criteria
- [x] `SentRequestsStore` resides in [`packages/yume-addons/src/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/sent-requests-store.ts) with zero `electron`, `src/`, or direct `console.*` usage, backed by `IAddonFileSystem` and `AddonLogger` (`NOOP_LOGGER` default), creates missing parent directories via `this.fs.mkdir(dirnameCrossPlatform(this.filePath), { recursive: true })` before `writeFileAtomic`, and quarantines corrupt files using a per-instance monotonic sequence suffix (`${this.filePath}.corrupt.${this.nowFn()}.${++this.quarantineSequence}`) with rename error isolation via `safeLog` (`error: err`).
- [x] [`src/main/addons/sent-requests-store.ts`](file:///d:/Projects/YumeShelf/src/main/addons/sent-requests-store.ts) is deleted and all main-process and test callers import from `@yumeshelf/addons`.
- [x] All existing `SentRequestsStore` assertions in [`src/main/addons/addon-host-service.test.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts) and [`src/main/ipc/controllers/addons.controller.test.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts) pass alongside the new headless package tests (including missing parent-directory creation on POSIX and Windows paths, compile-time `@ts-expect-error` option-bag contract checks) and ESM/CJS smoke checks.
- [x] Execute automated verification command: `pnpm --filter @yumeshelf/addons test && pnpm --filter @yumeshelf/addons typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts src/main/ipc/controllers/addons.controller.test.ts`.

## Verification Command
```bash
pnpm --filter @yumeshelf/addons test && pnpm --filter @yumeshelf/addons typecheck && npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts src/main/ipc/controllers/addons.controller.test.ts
```
