# 01 - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility

## Epic
PRD: Headless Add-on Core & Runtime Engine (Epic 04.1)

## Status
planned

## Blocked by
None - can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Scaffold `packages/yume-addons` Workspace Package**:
  - **Files:** **[NEW]** [package.json](file:///d:/Projects/YumeShelf/packages/yume-addons/package.json), **[NEW]** [tsconfig.json](file:///d:/Projects/YumeShelf/packages/yume-addons/tsconfig.json), **[NEW]** [tsconfig.test.json](file:///d:/Projects/YumeShelf/packages/yume-addons/tsconfig.test.json), **[NEW]** [tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tsup.config.ts), **[NEW]** [src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md), **[MODIFY]** [package.json](file:///d:/Projects/YumeShelf/package.json), **[MODIFY]** [tsconfig.json](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [pnpm-lock.yaml](file:///d:/Projects/YumeShelf/pnpm-lock.yaml)
  - Configure dual ESM/CJS build matching `packages/yume-translator` conventions (`tsup` + `tsc --emitDeclarationOnly`, `"sideEffects": false`, `"files": ["dist"]`, `"exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js", "require": "./dist/index.cjs", "default": "./dist/index.js" } }`, explicit named exports in `src/index.ts`, zero third-party runtime dependencies — only `"@yumeshelf/engine": "workspace:*"` and Node built-ins, zero Electron imports, `packages/yume-addons/tsconfig.test.json` mirroring `packages/yume-translator/tsconfig.test.json`, `"typecheck": "tsc --noEmit && tsc --noEmit -p tsconfig.test.json"`, `"test:run": "node --experimental-strip-types --test tests/**/*.test.ts"`, and `"test": "npm run build && npm run test:run"` in `packages/yume-addons/package.json` `scripts`).
  - In root `package.json`: register `"@yumeshelf/addons": "workspace:*"` in `dependencies`, add `"build:addons": "pnpm --filter @yumeshelf/addons build"` and `"test:addons": "pnpm --filter @yumeshelf/addons test"` in `scripts`, chain `npm run build:addons` into `scripts.build:main` (`"build:main": "npm run build:engine && npm run build:translator && npm run build:addons && npm run compile:main"`), and add `"packages/yume-addons/dist/**/*"` and `"packages/yume-addons/package.json"` to `build.files`.
  - Add `"@yumeshelf/addons": ["./packages/yume-addons/src/index.ts"]` to root `tsconfig.json` `compilerOptions.paths` alongside `@yumeshelf/engine` and `@yumeshelf/translator`, and run `pnpm install` to update `pnpm-lock.yaml` and create the `node_modules/@yumeshelf/addons` workspace symlink.
- [ ] 2. **Engine Compatibility Evaluator in `@yumeshelf/engine`**:
  - **Files:** **[NEW]** [compatibility.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/rules/compatibility.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/rules/index.ts)
  - Define and export the canonical compatibility contract in `packages/yume-engine/src/rules/compatibility.ts` (re-exported via `packages/yume-engine/src/rules/index.ts`, which `packages/yume-engine/src/index.ts` already re-exports):
    ```ts
    export interface EngineCompatibilityRule {
      readonly tag: F95EngineTag;
      readonly variants?: readonly string[];
      readonly arch?: readonly Exclude<GameEngineProfile['arch'], 'unknown'>[];
    }
    export type EngineCompatibilityRules = '*' | readonly (F95EngineTag | EngineCompatibilityRule)[];
    export type EngineCompatibilityResult = 'exact' | 'partial-unverified' | 'incompatible';
    export type EngineCompatibilityInput = GameEngineProfile | F95EngineTag | 'Unknown' | null | undefined;
    ```
  - Export `evaluateEngineCompatibility(profileOrTag: EngineCompatibilityInput, rules: EngineCompatibilityRules): EngineCompatibilityResult` and `matchesEngineCompatibility(profileOrTag: EngineCompatibilityInput, rules: EngineCompatibilityRules): boolean`.
  - Enforce strict rules: do **NOT** mutate `F95EngineTag` to add `'Unknown'`; treat `null | undefined | 'Unknown'` or `{ tag: 'Others', family: 'unknown' }` as unidentified (`'exact'` only when `rules === '*'`, `'incompatible'` otherwise); specific tags (`['X', 'Y']`) return `'incompatible'` for engine `Z` and unidentified inputs; within each single rule, evaluate known constrained fields (`tag`, known `variant`, and known `arch !== 'unknown'`) for mismatch **first** so any known mismatch immediately returns `'incompatible'` before missing/unknown metadata (`profile.arch === 'unknown'` or absent `variant` on bare `F95EngineTag` inputs) can yield `'partial-unverified'`:
    ```ts
    function evaluateSingleRule(
      profileOrTag: Exclude<EngineCompatibilityInput, null | undefined | 'Unknown'>,
      rule: F95EngineTag | EngineCompatibilityRule
    ): EngineCompatibilityResult {
      const tag = typeof profileOrTag === 'string' ? profileOrTag : profileOrTag.tag;
      const variant = typeof profileOrTag === 'string' ? undefined : profileOrTag.variant;
      const arch = typeof profileOrTag === 'string' ? undefined : profileOrTag.arch;

      if (typeof rule === 'string') {
        return tag === rule ? 'exact' : 'incompatible';
      }
      if (tag !== rule.tag) return 'incompatible';

      // 1. Fail-fast on any known constrained field mismatch
      if (rule.variants && variant !== undefined && !rule.variants.includes(variant)) {
        return 'incompatible';
      }
      if (rule.arch && arch !== undefined && arch !== 'unknown' && !rule.arch.includes(arch)) {
        return 'incompatible';
      }

      // 2. Missing/unknown metadata on a constrained field yields 'partial-unverified'
      const missingVariant = Boolean(rule.variants && variant === undefined);
      const missingArch = Boolean(rule.arch && (arch === undefined || arch === 'unknown'));
      if (missingVariant || missingArch) {
        return 'partial-unverified';
      }
      return 'exact';
    }
    ```
    Iterate all rules in `rules` and return the highest-precedence match (`'exact' > 'partial-unverified' > 'incompatible'`), short-circuiting only on `'exact'` (never short-circuiting on the first matching `tag` that yields `'incompatible'` or `'partial-unverified'`); and lock `matchesEngineCompatibility(profileOrTag, rules)` to return `evaluateEngineCompatibility(profileOrTag, rules) !== 'incompatible'` (`true` for `'exact'` and `'partial-unverified'`, `false` only for `'incompatible'`).
- [ ] 3. **Writable VFS Seam (`IAddonFileSystem`) & Programmatic Error Taxonomy (`AddonError`)**:
  - **Files:** **[NEW]** [fs-adapter.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/fs-adapter.ts), **[NEW]** [errors.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/errors.ts)
  - Define `AddonFileStat`, `IAddonFileSystem`, `NodeAddonFileSystem`, and `InMemoryAddonFileSystem` in `packages/yume-addons/src/fs-adapter.ts` (banning direct `node:fs` / `node:fs/promises` imports outside `fs-adapter.ts`):
    ```ts
    import type { Readable, Writable } from 'node:stream';

    export interface AddonFileStat {
      size: number;
      isDirectory(): boolean;
      isFile(): boolean;
      isSymbolicLink(): boolean;
      mtimeMs?: number;
    }

    export interface IAddonFileSystem {
      readFile(path: string, encoding?: BufferEncoding): Promise<string | Buffer>;
      readRange(path: string, offset: number, length: number): Promise<Buffer>;
      createReadStream(path: string, options?: { start?: number; end?: number }): Readable;
      writeFile(path: string, data: string | Buffer): Promise<void>;
      writeFileAtomic(path: string, data: string | Buffer): Promise<void>;
      createWriteStream(path: string): Writable;
      stat(path: string): Promise<AddonFileStat>;
      lstat(path: string): Promise<AddonFileStat>;
      realpath(path: string): Promise<string>;
      readdir(path: string): Promise<string[]>;
      mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
      copyFile(src: string, dest: string): Promise<void>;
      rename(oldPath: string, newPath: string): Promise<void>;
      unlink(path: string): Promise<void>;
      rmdir(path: string): Promise<void>;
      rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
      exists(path: string): Promise<boolean>;
    }
    ```
  - Implement `NodeAddonFileSystem.writeFileAtomic`: stage a unique sibling `.tmp` file in `path.dirname(targetPath)` using `crypto.randomUUID()` (preventing `EXDEV` and same-millisecond collisions), open with `fs.open(tmpPath, 'w')`, write data, `await handle.sync()`, and **close `handle` (`await handle.close(); handle = undefined;`) BEFORE calling `fs.rename(tmpPath, targetPath)`**; wrap `fs.rename(tmpPath, targetPath)` in a bounded retry loop (3–5 attempts with 50–200ms backoff) for transient `EBUSY`, `EPERM`, and `EACCES` errors; in `catch`, close `handle` if still open (`await handle.close().catch(() => {})`) and best-effort unlink `tmpPath` (`await fs.unlink(tmpPath).catch(() => {})`) before rethrowing. Allow `NodeAddonFileSystem` to accept an optional constructor options bag (`{ fsOps?: Pick<typeof fsPromises, 'open' | 'rename' | 'unlink' | ...>; sleepFn?: (ms: number) => Promise<void> }`, defaulting to `node:fs/promises` and `setTimeout`) for deterministic retry/cleanup testing without wall-clock sleeps. Implement `readRange(path, offset, length)` in `NodeAddonFileSystem` via `fsPromises.open(path, 'r')` + `handle.read(Buffer.allocUnsafe(length), 0, length, offset)` + `finally { await handle.close(); }` returning `buf.subarray(0, bytesRead)`, and in `InMemoryAddonFileSystem` via `buf.subarray(offset, offset + length)`. Implement `createReadStream(path, options)` in `NodeAddonFileSystem` via `node:fs` `createReadStream(path, options)`, and in `InMemoryAddonFileSystem` returning a `Readable` over the inclusive `[start ?? 0, end ?? buf.length - 1]` slice (matching Node `fs.createReadStream` inclusive `end` semantics). Implement `createWriteStream(path)` via `node:fs` `createWriteStream(path)` in `NodeAddonFileSystem` and as a `Writable` stream in `InMemoryAddonFileSystem` that collects chunks into the in-memory file entry on `_final` (cleaning up on error/destroy so no partial entry is committed).
  - Include a test-setup helper `addSymlink(linkPath: string, targetPath: string): void` on `InMemoryAddonFileSystem` (not on `IAddonFileSystem`) so symlink fixtures can be constructed deterministically across OSes, and ensure `InMemoryAddonFileSystem.rename` rejects renaming a directory over an existing non-empty directory (`ENOTEMPTY`/`EEXIST`/`EPERM` parity).
  - Define `AddonErrorCode`, `AddonError`, `ShimFileCollisionError`, and `isAddonError` in `packages/yume-addons/src/errors.ts` with a shared `Symbol.for('@yumeshelf/addons/AddonError')` brand marker for dual ESM/CJS `instanceof` / type-guard safety:
    ```ts
    export type AddonErrorCode =
      | 'MANIFEST_INVALID'
      | 'MANIFEST_VERSION_UNSUPPORTED'
      | 'SSRF_BLOCKED'
      | 'REGISTRY_FETCH_FAILED'
      | 'APP_VERSION_INCOMPATIBLE'
      | 'VARIANT_NOT_FOUND'
      | 'CHECKSUM_MISMATCH'
      | 'ARCHIVE_SECURITY_VIOLATION'
      | 'ARCHIVE_LIMIT_EXCEEDED'
      | 'SHIM_FILE_COLLISION'
      | 'PATH_CONTAINMENT_VIOLATION'
      | 'COMPANION_EXEC_BLOCKED';

    export class AddonError extends Error {
      constructor(
        public readonly code: AddonErrorCode,
        message: string,
        public readonly details?: Readonly<Record<string, unknown>>,
        options?: ErrorOptions
      ) {
        super(message, options);
        this.name = 'AddonError';
      }
    }
    ```
    with `ShimFileCollisionError extends AddonError` (`code = 'SHIM_FILE_COLLISION'`, `readonly addonIds: readonly [string, string]`, `readonly collidingPath: string`). Require `AddonError` (and inherited `ShimFileCollisionError`) to implement `toJSON()` and `[Symbol.for('nodejs.util.inspect.custom')]()` returning a sanitized plain object `{ name, code, message, details?, ... }` (including `addonIds` and `collidingPath` on `ShimFileCollisionError`) that: (a) redacts sensitive keys in `details` (case-insensitive match on `authorization`, `token`, `secret`, `password`, `apikey`, `api_key`, `cookie`) to `'[REDACTED]'`, traversing nested objects/arrays with a visited `Set<object>` cycle guard (`'[Circular]'`) and depth ceiling (`maxDepth = 8`, `'[Truncated]'`); and (b) strips URL userinfo using a linear-time pattern (`/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi` -> `'$1[REDACTED]@'`) in `message` and string values in `details`.
- [ ] 4. **Versioned Manifest Schema (`manifestVersion: 1`, `variants[]`) & Ingress Parser**:
  - **Files:** **[NEW]** [types.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/types.ts), **[NEW]** [manifest-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts)
  - Import `F95EngineTag`, `EngineCompatibilityRule`, and `EngineCompatibilityRules` directly from `@yumeshelf/engine` (zero duplicate rule definitions).
  - Define and export the minimal BYO-logger interface `AddonLogger` in `packages/yume-addons/src/types.ts` (re-exported from `src/index.ts`):
    ```ts
    export interface AddonLogger {
      debug?(message: string, meta?: Readonly<Record<string, unknown>>): void;
      info?(message: string, meta?: Readonly<Record<string, unknown>>): void;
      warn?(message: string, meta?: Readonly<Record<string, unknown>>): void;
      error?(message: string, meta?: Readonly<Record<string, unknown>>): void;
    }
    ```
    Add an internal zero-allocation `NOOP_LOGGER: AddonLogger = Object.freeze({})` and a non-blocking `safeLog(logger, level, message, getMeta?)` helper that checks `logger && logger !== NOOP_LOGGER && typeof logger[level] === 'function'` before invoking `getMeta?.()` (lazy allocation) and wraps the call in `try { ... } catch { /* never crash domain logic */ }`. Explicitly ban `console.log`, `console.warn`, `console.error`, `process.stdout.write`, `process.stderr.write`, and global `process.on('SIGTERM' | 'SIGINT' | 'uncaughtException')` handlers anywhere in `packages/yume-addons/src/`.
  - Define `AddonStrategy`, `AddonCategory`, `AddonVariantAsset`, `AddonConfigField`, `InstalledAddonRecord`, `GameAddonConfig`, and the **Discriminated Union** `AddonManifest` sharing `AddonManifestBase`:
    ```ts
    export type ShimVariantAsset = AddonVariantAsset & { readonly shimFiles: readonly string[] };
    export type CompanionVariantAsset = AddonVariantAsset & { readonly entryPoint: string; readonly companionArgs?: readonly string[] };
    export type CompositeVariantAsset = AddonVariantAsset & { readonly shimFiles?: readonly string[]; readonly entryPoint?: string; readonly companionArgs?: readonly string[] };

    export type AddonManifest =
      | (AddonManifestBase & { readonly strategy: 'launch-args'; readonly launchArgs?: readonly string[]; readonly launchEnv?: Readonly<Record<string, string>>; readonly variants?: readonly AddonVariantAsset[] })
      | (AddonManifestBase & { readonly strategy: 'shim'; readonly variants: readonly ShimVariantAsset[] })
      | (AddonManifestBase & { readonly strategy: 'companion'; readonly variants: readonly CompanionVariantAsset[] })
      | (AddonManifestBase & { readonly strategy: 'composite'; readonly launchArgs?: readonly string[]; readonly launchEnv?: Readonly<Record<string, string>>; readonly variants: readonly CompositeVariantAsset[] });
    ```
  - Implement fail-fast `parseAddonManifest(raw: unknown): AddonManifest` throwing `AddonError('MANIFEST_VERSION_UNSUPPORTED' | 'MANIFEST_INVALID', ...)`:
    - Reject unsupported `manifestVersion`, malformed IDs (`/^[a-z0-9][a-z0-9-]{1,63}$/`), absolute paths, `..` segments, null bytes (`\0`), and Windows drive-relative/UNC prefixes (`^[a-zA-Z]:`, `^\\\\`) in `entryPoint`/`shimFiles`, and prototype-pollution keys.
    - Parse `readmeUrl`, `changelogUrl` (when present), and every `downloadUrl` (top-level and inside `variants[]`) via `new URL(value)` and enforce a strict `https:` protocol allowlist (rejecting `http:`, `file:`, `javascript:`, `data:`, `ms-msdt:`, `smb:`, or malformed URLs with `AddonError('MANIFEST_INVALID', ...)`), and validate every `sha256` field against `/^[a-fA-F0-9]{64}$/` (rejecting malformed hashes with `AddonError('MANIFEST_INVALID', ...)`).
    - Implement an in-package SemVer 2.0.0 parser/comparator (do **NOT** import `semver`): enforce a strict input length ceiling (`<= 256` chars) and linear-time regex or deterministic split parser; reject leading zeros in numeric identifiers; order pre-release versions strictly below their corresponding release (`1.0.0-alpha < 1.0.0`) with numeric identifiers compared numerically and ranked lower than alphanumeric identifiers; and ignore build metadata (`+...`) during precedence comparison.
    - Normalize top-level `downloadUrl`/`sha256`/`shimFiles`/`entryPoint`/`companionArgs` into canonical `variants[]`; enforce that any asset-bearing manifest provides **exclusively** either top-level `downloadUrl`/`sha256` or non-empty `variants[]` (rejecting simultaneous top-level `downloadUrl`/`sha256` and `variants[]` with `AddonError('MANIFEST_INVALID', ...)`).
    - Enforce per-strategy invariants: `'shim'` requires every normalized variant to carry non-empty `shimFiles`; `'companion'` requires every normalized variant to carry non-empty `entryPoint`; `'composite'` requires at least one strategy payload (`launchArgs`/`launchEnv`, `shimFiles`, or `entryPoint`).
- [ ] 5. **Unit Test Suite for VFS Seam, Contracts, Dual-Format Exports & Compatibility**:
  - **Files:** **[NEW]** [fs-adapter.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/fs-adapter.test.ts), **[NEW]** [manifest-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-parser.test.ts), **[NEW]** [exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/exports-smoke.test.ts), **[NEW]** [compatibility.test.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/compatibility.test.ts)
  - All unit tests verifying public library contracts (`packages/yume-addons/tests/*.test.ts` and `packages/yume-engine/tests/compatibility.test.ts`) MUST import tested runtime symbols and types exclusively from the package public entrypoint (`../src/index.ts`), banning deep internal file imports.
  - In `exports-smoke.test.ts`, dynamically import `../dist/index.js` (ESM) and load `../dist/index.cjs` via `createRequire(import.meta.url)` (CJS), asserting that both entrypoints export `parseAddonManifest`, `AddonError`, `ShimFileCollisionError`, `isAddonError`, `InMemoryAddonFileSystem`, and `NodeAddonFileSystem`, and that cross-realm `isAddonError()` brand recognition succeeds in both directions (`esm.isAddonError(new cjs.AddonError('MANIFEST_INVALID', 'x')) === true` and `cjs.isAddonError(new esm.ShimFileCollisionError(['a', 'b'], 'foo.dll')) === true`).
  - Verify `InMemoryAddonFileSystem` atomic writes, `readRange` and `createReadStream` (`start`/`end` inclusive bounds), `createWriteStream` write/backpressure/error semantics (asserting `ws.destroy(new Error('abort'))` before `_final` leaves `await fs.exists(destPath) === false`), `lstat`, `realpath`, `addSymlink`, `rename` rejecting directory-over-non-empty-directory, and `rmdir` (`ENOTEMPTY`) semantics, plus `NodeAddonFileSystem.writeFileAtomic` via injected `fsOps` and `sleepFn` verifying transient `EBUSY`/`EPERM` rename retries and sibling `.tmp` cleanup on failure.
  - Verify `parseAddonManifest` `AddonError` codes (`MANIFEST_VERSION_UNSUPPORTED`, `MANIFEST_INVALID`), `AddonError` / `ShimFileCollisionError` `toJSON()` and `util.inspect()` redaction using a mixed-case sensitive key (`Authorization: 'Bearer secret'`) and URL userinfo (`https://user:pass@example.com/addon.zip`) while preserving `code`, `addonIds`, and `collidingPath`, discriminated union narrowing, rejection of simultaneous top-level `downloadUrl`/`sha256` and `variants[]`, illegal strategy/asset combinations, URL protocol rejections (`javascript:`, `file:`, `ms-msdt:`, `http:` on `readmeUrl`/`changelogUrl`/`downloadUrl`), path traversal/null-byte/drive-relative/UNC rejections (`\0`, `C:relative.exe`, `\\server\share\file.dll`), in-package SemVer 2.0.0 parsing/precedence rules, and compile-time `@ts-expect-error` negative assertions (constructing `strategy: 'shim'` without `shimFiles` or mutating `readonly` properties fails `tsc --noEmit -p tsconfig.test.json`).
  - Verify `evaluateEngineCompatibility` wildcard `'*'`, `X+Y` vs `Z` exclusion, `Unknown`/`null`/`undefined`/`{ tag: 'Others', family: 'unknown' }` handling, `'partial-unverified'` detection for `profile.arch === 'unknown'` and bare `F95EngineTag`, symmetric mixed-mismatch precedence (`{ tag: 'Unity', variant: 'il2cpp', arch: 'unknown', ... }` and `{ tag: 'Unity', variant: undefined, arch: 'x86', ... }` evaluated against `[{ tag: 'Unity', variants: ['mono'], arch: ['x64'] }]` both return `'incompatible'`, not `'partial-unverified'`), `matchesEngineCompatibility` returning `true` on `'partial-unverified'` inputs, multi-rule precedence (`[{ tag: 'Unity', arch: ['x86'] }, { tag: 'Unity', arch: ['x64'] }]` against a Unity `x64` profile returns `'exact'`), and a `@ts-expect-error` negative type assertion verifying `{ tag: 'Unity', arch: ['unknown'] }` is rejected at compile time.

## Acceptance Criteria
- [ ] `packages/yume-addons` builds cleanly with `"sideEffects": false`, explicit named exports, zero third-party runtime dependencies (zero phantom dependencies), zero Electron dependencies, zero direct `console.*`/`process.stdout`/`process.stderr` calls, zero global process signal handlers, and exports `parseAddonManifest`, `IAddonFileSystem`, `NodeAddonFileSystem`, `InMemoryAddonFileSystem`, `AddonError`, `ShimFileCollisionError`, `isAddonError`, `AddonLogger`, and all contract types.
- [ ] Dual-format smoke test imports built `dist/index.js` (ESM) and `dist/index.cjs` (CJS) and verifies cross-realm `isAddonError()` brand recognition; all library contract tests import exclusively from `../src/index.ts`.
- [ ] `IAddonFileSystem` implementations pass unit tests covering `InMemoryAddonFileSystem` atomic writes, `readRange` and `createReadStream` (`start`/`end` inclusive bounds), `createWriteStream` (including `ws.destroy()` leaving `exists === false`), `lstat`, `realpath`, `addSymlink`, `rename` directory-over-non-empty-directory rejection, and `rmdir` (`ENOTEMPTY`), plus `NodeAddonFileSystem.writeFileAtomic` pre-rename `handle.close()`, transient `EBUSY`/`EPERM` retry, and `.tmp` cleanup via injected `fsOps`/`sleepFn`.
- [ ] `AddonError` and `ShimFileCollisionError` implement cycle-safe `toJSON()` and `[Symbol.for('nodejs.util.inspect.custom')]()` redacting mixed-case sensitive `details` keys and URL userinfo; `parseAddonManifest` rejects unsupported `manifestVersion`, invalid SemVer, non-`https:` URLs (`readmeUrl`, `changelogUrl`, `downloadUrl`), traversal/null-byte/drive-relative/UNC paths, simultaneous top-level `downloadUrl`/`sha256` + `variants[]`, and illegal strategy/asset combinations with typed `AddonError` codes, and negative `@ts-expect-error` assertions verify discriminated union immutability.
- [ ] `evaluateEngineCompatibility` strictly excludes unmatched engines (`Z`, `Unknown` unless `'*'`), distinguishes `'exact'` vs `'partial-unverified'` (including `profile.arch === 'unknown'`), enforces known-mismatch precedence over unknown metadata (`'incompatible'` before `'partial-unverified'` for both `variant`-mismatch + `arch: 'unknown'` and `arch`-mismatch + `variant: undefined`), resolves multi-rule precedence (`'exact' > 'partial-unverified' > 'incompatible'`), and `matchesEngineCompatibility` returns `evaluateEngineCompatibility(...) !== 'incompatible'`.
- [ ] Execute automated verification command: `pnpm run build:main && pnpm run verify:deps && pnpm run typecheck && pnpm --filter @yumeshelf/addons typecheck && pnpm --filter @yumeshelf/engine typecheck && pnpm --filter @yumeshelf/addons test && pnpm run test:engine`.

## Verification Command
```bash
pnpm run build:main && pnpm run verify:deps && pnpm run typecheck && pnpm --filter @yumeshelf/addons typecheck && pnpm --filter @yumeshelf/engine typecheck && pnpm --filter @yumeshelf/addons test && pnpm run test:engine
```
