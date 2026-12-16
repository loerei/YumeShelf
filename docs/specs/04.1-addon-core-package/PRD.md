# PRD: Headless Add-on Core & Runtime Engine (Epic 04.1)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `5f064e8`

## Problem Statement

YumeShelf currently hardcodes game-augmenting integrations directly in `src/main/` (`src/main/translation/translation-service.ts` for XUnity.AutoTranslator and `native/background-injector/` for keeping unfocused games running). This couples third-party tool lifecycles, external downloads, and platform-specific binaries to the main application release cycle, blocks community-contributed tools, and creates Windows Defender false-positive exposure for the core installer.

## Solution

Deliver the standalone headless add-on foundation (`packages/yume-addons`, `@yumeshelf/addons`) and engine compatibility evaluator (`@yumeshelf/engine`) as an independently reviewable and testable package phase (`!NC0` intermediate foundation; zero Electron, `src/main/`, or `src/renderer/` coupling):

1. **Manifest Schema, Writable VFS Seam, Typed Error Taxonomy & Engine Compatibility (`@yumeshelf/addons` + `@yumeshelf/engine`):**
   - Dedicated writable filesystem port `IAddonFileSystem`, default `NodeAddonFileSystem`, and in-memory `InMemoryAddonFileSystem` test double (with test-setup `addSymlink()`), avoiding mutation of `@yumeshelf/engine`'s read-only `IFileSystem`.
   - Base `AddonError` (`code: AddonErrorCode`, `details`, `cause`, `Symbol.for('@yumeshelf/addons/AddonError')` brand, `isAddonError()`) and `ShimFileCollisionError extends AddonError` across all validation, SSRF, archive, installer, shim, and companion boundaries.
   - Versioned `AddonManifest` **Discriminated Union** on `strategy` (`manifestVersion: 1`, `minAppVersion`) supporting four launch-bound strategies: `launch-args`, `shim`, `companion`, and `composite`, with ingress normalization of top-level asset fields into canonical `variants[]` (`ShimVariantAsset`, `CompanionVariantAsset`, `CompositeVariantAsset`), declarative documentation metadata (`readmeUrl`, `changelogUrl`, or bundled `README.md` / `CHANGELOG.md`), and JSON `configSchema` (zero arbitrary third-party HTML/JS execution).
   - `evaluateEngineCompatibility(profileOrTag, rules): 'exact' | 'partial-unverified' | 'incompatible'` and `matchesEngineCompatibility(profileOrTag, rules): boolean` exported from `@yumeshelf/engine` (`packages/yume-engine/src/rules/compatibility.ts` re-exported via `rules/index.ts`), so add-ons scoped to engines `X+Y` never leak into engine `Z` or `Unknown` unless `'*'`.
2. **Hardened Registry, Installed Index & Archive Installer:**
   - Configurable remote registry client defaulting to GitHub Organization `yumeshelf/addon-registry` (`DEFAULT_ADDON_REGISTRY_URL`), injected via constructor options with an explicit opt-in `resolveRegistryUrlFromEnv(env?)` helper (zero ambient `process.env` reads in library core), atomic offline cache (`addons.json`), and local installed-state index (`installed.json` storing `installedAt`, global `pinned`, `autoUpdate`, `version`, `selectedVariant`).
   - Security-hardened `SSRFValidator`, `ZipExtractor` (Zip-Slip, Zip-Bomb with injectable `ZipExtractorOptions`, DOS device name, NTFS ADS, symlink/hardlink guards), `AddonInstaller` (enforcing `minAppVersion`, OS/arch variant resolution, SHA-256 verification, atomic staging, injectable `InstallerOptions` with `timeoutMs`/`AbortSignal`), and `LocalArchiveImporter`.
3. **Shim Lifecycle, Collision Guard, Companion Supervisor & Crash Recovery:**
   - Headless `AddonLifecycleEngine` with **pre-launch shim file collision fail-fast** (`ShimFileCollisionError`, preventing two enabled shims from overwriting the same relative path and corrupting `.yumeshelf-bak`), `.yumeshelf-session.json` lock, pre-launch rollback, reverse depth-first cleanup, and startup crash recovery (including corrupted session-file fallback scan).
   - Headless `CompanionSupervisor` enforcing `shell: false`, per-game PID tracking, injectable `CompanionSupervisorOptions` (`gracefulShutdownTimeoutMs`, `spawnFn`, `killTreeFn`), and clean process-tree teardown on game exit or `dispose()`.

## User Stories

1. As a maintainer, I want all add-on manifest parsing, SSRF/ZIP security, installation, shim rollback, and companion supervision isolated in a zero-Electron `@yumeshelf/addons` package so every security and crash-recovery invariant is testable in-memory.
2. As a player, I want YumeShelf to reject incompatible or corrupted add-on archives before installation and block conflicting shim file overwrites before launch so vanilla game files always restore cleanly on exit or after a crash.

## Implementation Decisions

1. **Workspace Package (`packages/yume-addons`, `@yumeshelf/addons`):**
   - All headless domain logic resides in `packages/yume-addons/` per `AGENTS.md` and `packages/README.md` (`"sideEffects": false`, explicit named exports in `src/index.ts`, zero third-party runtime dependencies beyond `"@yumeshelf/engine": "workspace:*"` and Node built-ins, zero Electron imports, zero direct `node:fs`/`node:fs/promises` imports outside `src/fs-adapter.ts`, zero direct `console.*`/`process.stdout`/`process.stderr` calls, and zero global `process.on('SIGTERM' | 'SIGINT' | 'uncaughtException')` handlers).
   - Injectable boundaries: `IAddonFileSystem` (defaulting to `NodeAddonFileSystem`), `AddonLogger` (defaulting to zero-allocation `NOOP_LOGGER` via non-blocking `safeLog`), `fetchFn`, `dnsResolver`, `spawnFn`, `killTreeFn`, `targetPlatform`, and closed typed operational option bags (`ZipExtractorOptions`, `RegistryClientOptions`, `InstalledAddonStoreOptions`, `InstallerOptions`, `AddonLifecycleEngineOptions`, `CompanionSupervisorOptions` — no `[key: string]: unknown` index signatures).
   - `AddonManifest` is a discriminated union on `strategy: 'launch-args' | 'shim' | 'companion' | 'composite'` sharing `AddonManifestBase` (`manifestVersion: 1`, `id`, `name`, `version`, `author`, `description`, `engineCompatibility: EngineCompatibilityRules`, `category`, optional `minAppVersion`, `readmeUrl`, `changelogUrl`, `configSchema`). At `parseAddonManifest` ingress, top-level `downloadUrl`/`sha256`/`shimFiles`/`entryPoint`/`companionArgs` are normalized into canonical `variants[]`; manifests supplying both top-level `downloadUrl`/`sha256` and `variants[]` simultaneously are rejected with `AddonError('MANIFEST_INVALID', ...)`.
   - Default registry constant points to `https://raw.githubusercontent.com/yumeshelf/addon-registry/main/registry.json` (`DEFAULT_ADDON_REGISTRY_URL`). `AddonRegistryClient` accepts `registryUrl?: string` strictly via constructor options; an explicit opt-in helper `resolveRegistryUrlFromEnv(env?: Readonly<Record<string, string | undefined>>): string` is exported for host callers (zero implicit `process.env` reads inside library core).
2. **Engine Compatibility Evaluation (`@yumeshelf/engine`):**
   - Define `EngineCompatibilityRule`, `EngineCompatibilityRules`, `EngineCompatibilityResult`, `EngineCompatibilityInput`, `evaluateEngineCompatibility`, and `matchesEngineCompatibility` canonically in `packages/yume-engine/src/rules/compatibility.ts`, re-exported from `packages/yume-engine/src/rules/index.ts` (and therefore `packages/yume-engine/src/index.ts`):
     - `'*'` returns `'exact'` for any game (including `null | undefined | 'Unknown'` or `{ tag: 'Others', family: 'unknown' }`). Do **NOT** mutate `F95EngineTag` to add `'Unknown'`.
     - Specific engine tags (e.g. `['X', 'Y']`) return `'incompatible'` for engine `Z` or unidentified inputs.
     - `EngineCompatibilityRule['arch']` is `readonly Exclude<GameEngineProfile['arch'], 'unknown'>[]`. When `tag` matches and a rule constrains `arch` or `variants`, `profile.arch === 'unknown'` or bare `F95EngineTag` inputs lacking `arch`/`variant` metadata return `'partial-unverified'`.
     - Multi-rule evaluation iterates all rules and returns the highest-precedence match (`'exact' > 'partial-unverified' > 'incompatible'`), short-circuiting only on `'exact'`; `matchesEngineCompatibility(profileOrTag, rules)` returns `evaluateEngineCompatibility(profileOrTag, rules) !== 'incompatible'`.
3. **Launcher Safety Boundary (In Scope vs. Out of Scope):**
   - **In Scope:** Pre-launch shim target-path collision detection (`ShimFileCollisionError`), strict path containment, `.yumeshelf-bak` backup/rollback, `.yumeshelf-session.json` crash recovery, companion tree teardown, static OS/`manifestVersion`/`minAppVersion`/SHA-256 checks.
   - **Out of Scope:** In-game runtime conflicts between non-colliding add-ons (hook clashes, conflicting CLI flags, mod dependency graphs, in-game crashes).
4. **Brownfield Preservation:**
   - Existing `src/main/`, `src/renderer/`, `game.autoTranslate`, and `game.runInBackground` remain completely untouched in `04.1`.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Adds new workspace package `packages/yume-addons` (`@yumeshelf/addons`), registers `"@yumeshelf/addons": "workspace:*"`, `build:addons` (chained into `build:main`), `test:addons`, and `packages/yume-addons/{dist/**/*,package.json}` in `build.files` in root `package.json`, updates `pnpm-lock.yaml` via `pnpm install`, adds the `"@yumeshelf/addons"` path alias to root `tsconfig.json`, adds its ownership entry in `packages/README.md`, and exports `EngineCompatibilityRule`, `EngineCompatibilityRules`, `EngineCompatibilityResult`, `EngineCompatibilityInput`, `evaluateEngineCompatibility`, and `matchesEngineCompatibility` from `@yumeshelf/engine`.

## Testing Decisions

- All workspace package tests run in-memory via Node's native test runner (`node --experimental-strip-types --test tests/**/*.test.ts`, matching `@yumeshelf/engine` and `@yumeshelf/translator`) using `InMemoryAddonFileSystem`, mock `fetchFn`, mock `dnsResolver`, mock `spawnFn`, and mock `killTreeFn` so Windows, Linux, and macOS paths and security boundaries are verified deterministically on any CI host.

## Out of Scope

- Electron main-process host adapter, `game.addons` persistence, `PlaytimeSessionManager` hooks, IPC controller, and Renderer Add-on Manager / 3-tier context menu UI (deferred to `04.2-addon-host-and-ui`).
- Batch `strategy: 'task'` queue engine, Floating Task Drawer, and Credential Vault (deferred to `04.3-addon-task-runner-and-vault`).
- Runtime conflicts between non-colliding add-ons inside games (hook clashes, mod dependency resolution, in-game crashes; YumeShelf guarantees disk/rollback safety only).
- Migrating or removing legacy `runInBackground` / `native/background-injector/` (deferred to `19-addon-background-chromium-and-cleanup` and `20-addon-background-win32-hook`).
- Extracting `playtime-helper` into its own package (deferred to `21-playtime-helper-package-extraction`).
- Migrating or removing legacy `game.autoTranslate` / `src/main/translation/translation-service.ts` (deferred to `22-addon-xunity-autotranslator-migration`).
- Standalone `yumeshelf/addon-rpgm-pre-translator` repository.

## Tickets

Execution order (linear critical path): `01` -> `02` -> `03`.

- `01` - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility (`tickets/01-scaffold-yume-addons-and-manifest-contracts.md`)
- `02` - SSRF Validator, Remote Registry, Installed Index & Hardened Archive Installer (`tickets/02-ssrf-registry-and-archive-installer.md`)
- `03` - Shim Mirroring, Collision Guard, Companion Supervisor & Crash Recovery (`tickets/03-shim-companion-lifecycle-and-recovery.md`)
