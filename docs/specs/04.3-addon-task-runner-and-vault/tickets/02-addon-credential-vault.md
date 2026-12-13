# 02 - Generalized Add-on Credential Vault, Env Injection & Secret Redaction

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

## Status
planned

## Blocked by
- `01` - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Manifest `credentialsSchema` & Secret Redaction Utility (`@yumeshelf/addons`)**:
  - **Files:** **[MODIFY]** [types.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/types.ts), **[MODIFY]** [manifest-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts), **[MODIFY]** [errors.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/errors.ts), **[MODIFY]** [task-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-parser.ts), **[MODIFY]** [task-runner.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-runner.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts), **[MODIFY]** [manifest-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-parser.test.ts), **[MODIFY]** [task-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/task-parser.test.ts), **[MODIFY]** [task-runner.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/task-runner.test.ts), **[MODIFY]** [exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/exports-smoke.test.ts)
  - Add `AddonCredentialField` to `AddonManifestBase.credentialsSchema?: readonly AddonCredentialField[]` (available to both `'task'` and `'companion'` / `'composite'` add-ons).
  - Implement a shared `isBlockedCredentialEnvVar(name: string): boolean` helper in `packages/yume-addons/src/manifest-parser.ts` (re-exported from `packages/yume-addons/src/index.ts` for reuse by `AddonCredentialVault`) that normalizes `const normalized = name.trim().toUpperCase();` before rejecting:
    - Prefixes: `DYLD_*`, `LD_*` (covers `DYLD_LIBRARY_PATH`, `DYLD_FRAMEWORK_PATH`, `DYLD_FALLBACK_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, etc.)
    - Exact names: `PATH`, `PATHEXT`, `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `ELECTRON_RUN_AS_NODE`, `COMSPEC`, `SYSTEMROOT`, `WINDIR`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `PYTHONPATH`, `PYTHONSTARTUP`, `BASH_ENV`, `ENV`, `IFS`, `OPENSSL_CONF`.
  - Validate `credentialsSchema`: max 16 fields, unique `key` (`^[a-zA-Z0-9_-]{1,64}$`), optional `envVar` matching `^[A-Z][A-Z0-9_]{1,63}$` and NOT failing `isBlockedCredentialEnvVar()`, and reject duplicate effective env-var names within a single `credentialsSchema` (e.g., `api_key` and `api-key` both defaulting to `YUMESHELF_CREDENTIAL_API_KEY`, or colliding with an explicit `envVar`). Default env var name when `envVar` is omitted: `YUMESHELF_CREDENTIAL_<UPPER_SNAKE_KEY>`.
  - Add `'CREDENTIAL_MISSING'` and `'CREDENTIAL_INVALID_KEY'` to `AddonErrorCode`.
  - Implement `redactSecretValues(text: string, secretValues: readonly string[]): string` and `createSecretRedactor(secretValues: readonly string[]): (text: string) => string` in `task-parser.ts` (pre-filtering non-empty secret values >= 4 chars, URL-encoding, deduplicating, and sorting needles longest-first once at spawn time, replacing matches with `[REDACTED]`) and hook an optional `redactOutput?: (line: string) => string` callback into `TaskRunnerService` so task stdout/stderr progress messages, error summaries, and `this.logger` calls (including `stderr` snippets and spawn error messages) never leak configured secrets.
  - Add `'redactSecretValues'`, `'createSecretRedactor'`, and `'isBlockedCredentialEnvVar'` to `requiredExports` in `packages/yume-addons/tests/exports-smoke.test.ts`, and add adversarial unit tests in `packages/yume-addons/tests/manifest-parser.test.ts` (importing `isBlockedCredentialEnvVar` from `../dist/index.js`) asserting `DYLD_LIBRARY_PATH`, `LD_AUDIT`, `PATHEXT`, `NODE_EXTRA_CA_CERTS`, mixed-case `Path`, and duplicate effective env vars are rejected.
  ```ts
  export interface AddonCredentialField {
    readonly key: string;
    readonly label: string;
    readonly description?: string;
    readonly envVar?: string;
    readonly required?: boolean;
  }
  ```

- [x] 2a. **Elevate Shared Secret-Store Types & `resilientRename` to `src/main/core/`**:
  - **Files:** **[NEW]** [secret-store-types.ts](file:///d:/Projects/YumeShelf/src/main/core/secret-store-types.ts), **[NEW]** [resilient-rename.ts](file:///d:/Projects/YumeShelf/src/main/core/resilient-rename.ts), **[MODIFY]** [translation-secret-store.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/translation-secret-store.ts), **[MODIFY]** [fs-utils.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/fs-utils.ts)
  - Elevate the domain-agnostic secret-store contracts (`SafeStorageLike`, `SecretPersistenceMode`, `SecretStoreFsPromises`) and `resilientRename` together with `ensureWritable` from `src/main/save-editor/` to `src/main/core/secret-store-types.ts` and `src/main/core/resilient-rename.ts` (avoiding any `core/` -> `save-editor/` circular dependency), re-exporting them from `src/main/save-editor/translation-secret-store.ts` and `src/main/save-editor/fs-utils.ts` for zero-breakage brownfield compatibility.

- [ ] 2b. **Multi-Tenant `AddonCredentialVault` (`userData/credentials.enc`)**:
  - **Files:** **[NEW]** [addon-credential-vault.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-credential-vault.ts), **[NEW]** [addon-credential-vault.test.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-credential-vault.test.ts)
  - Implement `AddonCredentialVault` importing those shared primitives exclusively from `../core/...` (never `../save-editor/...`), reusing the serialized write queue, future-schema guard (`schemaVersion > 1` -> `FUTURE_SCHEMA_VERSION` on write), corrupt-file quarantine (`*.corrupt.<ts>`), and atomic temp-file + `0o600` + `resilientRename` pattern.
  - `#ensureLoaded()` MUST NOT set `this.#loaded = true` before `await this.#fsImpl.readFile(this.#credentialsFilePath)` completes. Set `this.#loaded = true` only on terminal load completion (`!isEncryptionAvailable()`, `ENOENT`, successful decrypt/parse, or completed corrupt-file quarantine) so transient non-`ENOENT` read errors (`EBUSY`, `EACCES`, `EIO`) leave `#loaded === false` and force a retry on the next operation instead of treating the vault as empty:
    ```ts
    async #ensureLoaded(): Promise<void> {
      if (this.#loaded) {
        return;
      }
      if (!this.#safeStorage.isEncryptionAvailable()) {
        this.#loaded = true;
        return;
      }
      let encryptedBuffer: Buffer;
      try {
        encryptedBuffer = (await this.#fsImpl.readFile(this.#credentialsFilePath)) as Buffer;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
          this.#loaded = true;
          return;
        }
        throw err; // Keep #loaded === false so subsequent calls retry disk hydration
      }
      // ... decrypt/parse/quarantine ...
      this.#loaded = true;
    }
    ```
  - Store multi-tenant map `{ schemaVersion: 1, addons: Record<addonId, Record<key, string>> }` encrypted via `safeStorage.encryptString()`. When `safeStorage.isEncryptionAvailable()` is false, operate in `'session-memory'` mode (never writing plaintext to disk).
  - Guard all `addonId` and `key` lookups with `isSafeRecordKey` / `Object.create(null)` to prevent prototype pollution.
  - Enforce concrete value bounds in `setCredential(addonId, key, value)`: `typeof value === 'string'`, `value.length <= 8192`, and `!value.includes('\0')` (throwing `AddonError('CREDENTIAL_INVALID_KEY', ...)` on violation).
  - Enforce `isBlockedCredentialEnvVar()` (imported from `@yumeshelf/addons`) symmetrically in `resolveEnvForAddon()` before returning `env`, throwing `AddonError('CREDENTIAL_INVALID_KEY', ...)` if a tampered or programmatically constructed schema attempts to inject a blocked env var (including mixed-case Windows variants like `Path` or `ComSpec`).
  - Expose `getStatus(addonId, schema): Promise<{ persistenceMode: SecretPersistenceMode; configured: Record<string, boolean> }>`, `setCredential(addonId, key, value)`, `deleteCredential(addonId, key)`, `clearAddonCredentials(addonId)`, and internal main-only `resolveEnvForAddon(addonId, schema): Promise<{ env: Record<string, string>; secretValues: string[]; missingRequired: string[] }>`.
  - Include unit tests in `src/main/addons/addon-credential-vault.test.ts` covering future-schema guard, corrupt-file quarantine, transient `readFile` failure recovery (where the initial `readFile` rejects once with `EBUSY` with existing encrypted credentials on disk, asserting that the initial call rejects, a subsequent `setCredential` retries `readFile`, and previously persisted credentials for other add-ons are preserved rather than overwritten), blocked env-var defense-in-depth (`DYLD_LIBRARY_PATH`, `LD_AUDIT`, `PATHEXT`, mixed-case `Path`), oversized `value > 8192` chars, and `value` containing `\0`.

- [ ] 3. **Env-Only Secret Injection (`TaskRunner` + `CompanionSupervisor`) & Credential IPC**:
  - **Files:** **[MODIFY]** [addon-host-service.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts), **[MODIFY]** [addon-host-service.test.ts](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts), **[MODIFY]** [addons.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), **[MODIFY]** [addons.controller.test.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts), **[MODIFY]** [preload.ts](file:///d:/Projects/YumeShelf/src/preload.ts), **[MODIFY]** [ipc.d.ts](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts), **[MODIFY]** [main.ts](file:///d:/Projects/YumeShelf/src/main.ts)
  - Wire `AddonCredentialVault` into `AddonHostService` (defaulting to `path.join(app.getPath('userData'), 'credentials.enc')` in `src/main.ts`, injectable in tests).
  - In `AddonHostService` (`setAddonCredential` / `deleteAddonCredential` / `getAddonCredentialsStatus`), require `addonId` to resolve to an installed add-on record with a `manifest.credentialsSchema`, and require `key` to be explicitly declared in `manifest.credentialsSchema` (otherwise throw `AddonError('CREDENTIAL_INVALID_KEY', ...)`).
  - Secret resolution for `task` actions and `companion` launches:
    - In `enqueueAddonTask()`, perform a fail-fast `vault.getStatus(addonId, schema)` check before enqueueing (throwing `AddonError('CREDENTIAL_MISSING', ...)` listing missing required field keys, never values, if any required credential is not configured) **without** storing decrypted plaintext `env` or `secretValues` on the queued task record. Pass a lazy `resolveEnv` wrapper to `TaskRunnerService.enqueue()` that calls `vault.resolveEnvForAddon(addonId, schema)` at spawn time (`queued -> running`), checks `if (resolved.missingRequired.length > 0) throw new AddonError('CREDENTIAL_MISSING', ...)`, and returns `{ env: resolved.env, secretValues: resolved.secretValues }`. Compose `sanitizeUserPaths` alongside `createSecretRedactor` in `AddonHostService`'s `redactOutput` callback so local OS usernames in raw spawn/stderr messages are normalized before reaching `AddonTaskRecord.errorMessage` and `FloatingTaskDrawer`.
    - For `companion` launches in `handleBeforeLaunch`, call `resolveEnvForAddon()`; if `missingRequired.length > 0`, log a structured warning listing the missing field keys (never values) and launch without the missing env vars (non-fatal to game launch). Merge each companion's resolved credential `env` exclusively into that specific `companionSupervisor.launch(...)` call and never mutate `plan.launchEnv`.
  - On `uninstall(addonId)`, call `await this.taskRunner.cancelByAddon(addonId)` before removing files and clearing that add-on's stored credentials via `vault.clearAddonCredentials(addonId)` (ensuring `clearAddonCredentials` only persists when the add-on actually had stored entries or catches/logs `FUTURE_SCHEMA_VERSION` so uninstalling an add-on without credentials does not fail in future-schema mode).
  - Register validated IPC handlers in `AddonsIpcController` (with `assertAllowedSenderFrame`, concrete value bounds `typeof value === 'string' && value.length <= 8192 && !value.includes('\0')` on `addons:credentials-set`, and sanitized error logging that never logs `value`):
    - `addons:credentials-status` -> `{ persistenceMode, configured }` (boolean map only, never plaintext)
    - `addons:credentials-set` -> `void`
    - `addons:credentials-delete` -> `void`
  - Add adversarial unit tests: in `src/main/addons/addon-host-service.test.ts` verifying rejection of uninstalled `addonId`, undeclared `key`, verifying that deleting a credential or uninstalling an add-on while a task is queued prevents spawning with stale/revoked secrets, and verifying that `handleBeforeLaunch` injects resolved credential env vars into `companionSupervisor.launch(...)` without mutating `plan.launchEnv` while logging a warning (without aborting game launch) when `missingRequired.length > 0`; in `src/main/ipc/controllers/addons.controller.test.ts` verifying rejection of oversized `value > 8192` chars and `value` containing `\0`.
  - Expose `getAddonCredentialsStatus`, `setAddonCredential`, `deleteAddonCredential` on `window.electronAPI` in `src/preload.ts` and `src/shared/types/ipc.d.ts`.

## Acceptance Criteria
- [ ] Plaintext credentials are never written to disk (even when `safeStorage.isEncryptionAvailable()` is false), never retained in queued task records, never passed in CLI argv, and never returned over IPC.
- [ ] Blocked system env vars (`DYLD_*`/`LD_*` prefixes, `PATH`, `PATHEXT`, `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, etc.) and duplicate effective env vars are rejected at manifest parse time and symmetrically enforced case-insensitively in `AddonCredentialVault.resolveEnvForAddon()`.
- [ ] `AddonHostService` and `AddonsIpcController` reject uninstalled `addonId`, undeclared `key`, oversized values (`> 8192`), and NUL bytes (`\0`).
- [ ] Both `task` and `companion` child processes receive configured credentials exclusively via environment variables (lazily resolved at spawn time for tasks), and task stdout/stderr/error/logger messages scrub configured secret values to `[REDACTED]`.
- [ ] Transient non-`ENOENT` `readFile` errors (`EBUSY`, `EACCES`, `EIO`) in `AddonCredentialVault.#ensureLoaded()` do not mark the vault loaded or cause subsequent writes to overwrite existing credentials.
- [ ] Uninstalling an add-on cancels its queued/active tasks via `cancelByAddon(addonId)` and purges its stored credentials from `AddonCredentialVault`.
- [ ] Execute automated verification command: `pnpm run build:addons && pnpm --filter @yumeshelf/addons run typecheck && pnpm --filter @yumeshelf/addons run test:run && pnpm run typecheck && pnpm exec vitest run src/main/addons/addon-credential-vault.test.ts src/main/addons/addon-host-service.test.ts src/main/ipc/controllers/addons.controller.test.ts src/main/save-editor/translation-secret-store.test.ts src/main/save-editor/fs-utils.test.ts && pnpm run build:main && pnpm run build:preload`.

## Verification Command
```bash
pnpm run build:addons && pnpm --filter @yumeshelf/addons run typecheck && pnpm --filter @yumeshelf/addons run test:run && pnpm run typecheck && pnpm exec vitest run src/main/addons/addon-credential-vault.test.ts src/main/addons/addon-host-service.test.ts src/main/ipc/controllers/addons.controller.test.ts src/main/save-editor/translation-secret-store.test.ts src/main/save-editor/fs-utils.test.ts && pnpm run build:main && pnpm run build:preload
```
