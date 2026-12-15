# 01 — Per-Game Shim Variant Selection, `shimRoot`, & `shimTemplates`

## Epic
PRD: XUnity.AutoTranslator Add-on Migration & Legacy Decommissioning (Epic 22)

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Add Optional `shimRoot` & `shimTemplates` to `@yumeshelf/addons` Manifest Schema & Parser**:
  - **Files:** **[MODIFY]** [`packages/yume-addons/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/types.ts), **[MODIFY]** [`packages/yume-addons/src/manifest-parser.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts), **[MODIFY]** [`packages/yume-addons/src/errors.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/errors.ts), **[MODIFY]** [`packages/yume-addons/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Add `ShimTemplateSpec` (`{ readonly source: string; readonly target: string }`) and optional `shimRoot?: string` / `shimTemplates?: readonly ShimTemplateSpec[]` to `AddonVariantAsset`, `ShimVariantAsset`, and `CompositeVariantAsset`, and re-export `ShimTemplateSpec` and `MAX_SHIM_TEMPLATE_BYTES` from `packages/yume-addons/src/index.ts`.
  - Validate `shimRoot` (non-empty relative POSIX path, no leading `/`, no `..`, no `:` or NUL) and `shimTemplates` (valid relative `source` and `target` paths, no duplicates, no overlap with `shimFiles` targets within the same variant). When normalizing top-level single-variant manifests (`hasTopLevelAsset`), also forward `shimRoot: obj.shimRoot` and `shimTemplates: obj.shimTemplates` into `parseVariantAsset(...)` for parity with `variants[]` manifests. Preserve full backwards compatibility for existing manifests without `shimRoot` or `shimTemplates`.
  - Add `ADDON_CONFIG_INVALID` error code if absent (or reuse validated `AddonErrorCode`) for invalid template setting values at launch time.

- [x] 2. **Support `shimRoot` & Transactional `shimTemplates` Rendering in `AddonLifecycleEngine`**:
  - **Files:** **[MODIFY]** [`packages/yume-addons/src/lifecycle-engine.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/src/lifecycle-engine.ts)
  - Extend `EnabledAddonInput` with optional `readonly settings?: Readonly<Record<string, string | number | boolean>>`.
  - Resolve `shimFiles` and `shimTemplates[].source` relative to `shimRoot` (when specified) inside `installDir`, enforcing strict symlink and containment validation (`isStrictlyContained(addonDirReal, srcReal)`).
  - Guard the Phase 2 shim processing block on `(variant?.shimFiles?.length || variant?.shimTemplates?.length)` (so `composite` add-ons declaring `shimTemplates` without `shimFiles` are not skipped). Render `shimTemplates` in memory during Phase 2 pre-flight validation by substituting `{{settings.<key>}}` from `entry.settings` falling back to `manifest.configSchema` defaults:
    - Define `export const MAX_SHIM_TEMPLATE_BYTES = 1_048_576;` (1 MiB) and check `srcLstat.size > MAX_SHIM_TEMPLATE_BYTES` (and `!srcLstat.isFile()`) *before* calling `this.fs.readFile(srcPath, 'utf8')`, throwing `new AddonError('ARCHIVE_LIMIT_EXCEEDED', ...)` on violation.
    - Enforce `Object.hasOwn(entry.settings, key) && entry.settings[key] !== undefined` when resolving `{{settings.<key>}}` from `entry.settings` so `Object.prototype` properties (`toString`, `valueOf`, `hasOwnProperty`) cannot be interpolated (throwing `AddonError('ADDON_CONFIG_INVALID', ...)`) and explicit `undefined` values fall back cleanly to `configSchema` defaults.
    - Reject prototype keys (`__proto__`, `constructor`, `prototype`), `credential.*`/`secret.*` keys, missing required/unresolved keys, and substituted values containing `\r`, `\n`, or `\0`.
  - Include rendered `shimTemplates[].target` in cross-add-on collision detection (`ShimFileCollisionError`), `deployedFiles`, `backedUpFiles` (`.yumeshelf-bak`), `createdDirs`, and Phase 4 atomic deployment + `cleanupSession` rollback.
  - Ensure untracked files created at runtime inside deployed directories (e.g. `BepInEx/Translation/**`) are never unlinked on `cleanupSession`.

- [ ] 3. **Per-Game Unity Variant Resolution (`engineVariant` + `gameArch`) in `AddonHostService`**:
  - **Files:** **[MODIFY]** [`src/main/addons/addon-host-service.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.ts)
  - Add `GameVariantProfile` and an optional injectable `inspectExecutable` seam to `AddonHostServiceOptions`:
    ```ts
    export interface GameVariantProfile {
      readonly engineVariant?: string;
      readonly gameArch?: 'x64' | 'arm64' | 'x86';
    }

    // In AddonHostServiceOptions:
    readonly inspectExecutable?: (
      exePath: string
    ) => Promise<Pick<GameEngineProfile, 'variant' | 'arch'>>;
    ```
    defaulting to `(exePath) => YumeEngine.inspectExecutable(exePath)`.
  - Update `selectVariantIndex(record, gameProfile?)` with explicit precedence:
    - When `gameProfile` is provided AND `manifest.variants` contains per-game discriminators (any variant declaring `engineVariant` or distinct `arch` values), evaluate `(!v.os || v.os.includes(targetOs)) && (!v.engineVariant || v.engineVariant === gameProfile.engineVariant) && (!v.arch || v.arch.includes(gameProfile.gameArch ?? this.targetArch))` **before** checking `record.selectedVariant` (pinned at install time by `AddonInstaller.install`, e.g. `"mono-x64"`).
    - If the per-game predicate returns `-1` (e.g., failed/unknown inspection), or when `gameProfile` is omitted (e.g., task-runner calls) or no variant declares per-game discriminators, fall back to `record.selectedVariant` (if valid) before falling back to host `(os, arch)` or `0`.
  - In `handleBeforeLaunch`, invoke `this.inspectExecutable(context.exePath)` (lazy, only when at least one enabled add-on declares `engineVariant` or multiple `arch` variants). In the `catch (inspectErr)` fallback before falling back to `mapStoredEngineToCompatibilityInput(gameRecord?.engine)`, log a structured warning via `this.logger.warn`:
    ```ts
    this.logger.warn(
      '[ADDONS][LAUNCH] Failed to inspect game executable; falling back to stored engine profile',
      {
        gameKey: sanitizeUserPaths(context.gameKey),
        errorChain: extractSanitizedCauseChain(inspectErr),
      }
    );
    ```
    Explicitly narrow `GameEngineProfile['arch']` (`'fat' | 'unknown'`) to `undefined` when mapping to `GameVariantProfile['gameArch']` so `selectVariantIndex` falls back cleanly to `this.targetArch` / `record.selectedVariant`, pass the resolved `GameVariantProfile` to `selectVariantIndex`, and forward `settings: cfg.settings` into `EnabledAddonInput`.
  - Ensure `AddonInstaller.install` continues installing a single matching archive cleanly when variants share a `downloadUrl` + `sha256` on the same OS.

- [ ] 4. **Unit & Integration Test Coverage**:
  - **Files:** **[MODIFY]** [`packages/yume-addons/tests/manifest-parser.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-parser.test.ts), **[MODIFY]** [`packages/yume-addons/tests/lifecycle-engine.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/lifecycle-engine.test.ts), **[MODIFY]** [`src/main/addons/addon-host-service.test.ts`](file:///d:/Projects/YumeShelf/src/main/addons/addon-host-service.test.ts)
  - Cover valid/invalid `shimRoot` & `shimTemplates` parsing (including top-level single-variant forwarding), symlink/escape rejection, `{{settings.<key>}}` substitution + default fallback + CRLF/NUL injection rejection, `.yumeshelf-bak` restore on pre-existing target config, preservation of runtime-created `BepInEx/Translation/` files during `cleanupSession`.
  - In `packages/yume-addons/tests/lifecycle-engine.test.ts`, explicitly test with zero filesystem mutations:
    - Template file exceeding `MAX_SHIM_TEMPLATE_BYTES` is rejected with `ARCHIVE_LIMIT_EXCEEDED` before reading/deploying.
    - `Object.prototype` keys (`{{settings.toString}}`, `{{settings.valueOf}}`) are rejected with `ADDON_CONFIG_INVALID` rather than interpolating `[native code]`.
    - Forbidden template keys (`{{settings.__proto__}}`, `{{settings.constructor}}`, `{{settings.prototype}}`, `{{settings.credential.apiKey}}`, `{{settings.secret.token}}`) and unresolved placeholders (`{{settings.unknownKey}}`) throw `AddonError` (`MANIFEST_INVALID` / `ADDON_CONFIG_INVALID`).
  - In `src/main/addons/addon-host-service.test.ts`, inject `inspectExecutable` via `AddonHostServiceOptions` (purely in-memory without host filesystem I/O or module-level `vi.mock`) and test all 4 `(mono|il2cpp, x86|x64)` cases plus failure-fallback paths using an `InstalledAddonRecord` with `selectedVariant: 'mono-x64'` (matching real `AddonInstaller.install` output) so launching `mono-x86`, `il2cpp-x64`, and `il2cpp-x86` games selects the exact per-game variant index, and assert that when `inspectExecutable` rejects, `logger.warn` is invoked with the sanitized `gameKey` and `errorChain` while falling back to `record.selectedVariant`.

## Acceptance Criteria
- [x] `parseAddonManifest` validates `shimRoot` and `shimTemplates` (both `variants[]` and top-level single-variant manifests) while remaining 100% backwards-compatible with existing manifests (`background-chromium`, `background-win32`).
- [x] `AddonLifecycleEngine.prepareLaunch` resolves `shimFiles` and `shimTemplates` under `shimRoot`, enforces containment and `MAX_SHIM_TEMPLATE_BYTES` (`ARCHIVE_LIMIT_EXCEEDED`), substitutes `{{settings.<key>}}` using `Object.hasOwn`, rejects `Object.prototype` keys, forbidden keys (`__proto__`, `constructor`, `prototype`, `credential.*`, `secret.*`), unresolved placeholders, and `\r`/`\n`/`\0` injection with zero filesystem mutations, backs up pre-existing targets to `.yumeshelf-bak`, and rolls back cleanly while preserving runtime-created user files.
- [ ] On a `win32`/`x64` host, `AddonHostService.handleBeforeLaunch` selects the exact matching `(mono|il2cpp, x86|x64)` variant for each Unity game even when `InstalledAddonRecord.selectedVariant` is `'mono-x64'`, logs a sanitized warning (`gameKey`, `errorChain`) via `logger.warn` when `inspectExecutable` rejects while falling back cleanly to `record.selectedVariant`, uses injectable `inspectExecutable` in-memory, and passes per-game `settings` to `AddonLifecycleEngine`.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/addons test && pnpm --filter @yumeshelf/addons typecheck && pnpm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts`.

## Verification Command
```bash
pnpm --filter @yumeshelf/addons test && pnpm --filter @yumeshelf/addons typecheck && pnpm run typecheck && pnpm exec vitest run src/main/addons/addon-host-service.test.ts
```
