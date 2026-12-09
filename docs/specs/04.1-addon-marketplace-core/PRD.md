# PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `d5215e5`

## Problem Statement

YumeShelf currently hardcodes game-augmenting integrations directly in `src/main/` (`src/main/translation/translation-service.ts` for XUnity.AutoTranslator and `native/background-injector/` for keeping unfocused games running). This couples third-party tool lifecycles, external downloads, and platform-specific binaries to the main application release cycle, blocks community-contributed tools, and creates Windows Defender false-positive exposure for the core installer.

## Solution

Split the original monolithic Epic 04 into two cohesive platform phases. **Epic 04.1** delivers the core add-on platform without breaking or migrating legacy `autoTranslate` or `runInBackground` features:

1. **Headless Add-on Core (`packages/yume-addons`, `@yumeshelf/addons`):**
   - Versioned `AddonManifest` schema (`manifestVersion: 1`, `minAppVersion`) supporting four launch-bound strategies: `launch-args` (injecting CLI flags and environment variables into game launches), `shim` (transactional file mirroring into `gameDir` with `.yumeshelf-bak` backup and rollback), `companion` (supervised sidecar process terminated on game exit), and `composite` (combined `launch-args`/`shim`/`companion`).
   - Multi-variant asset support (`variants[]` keyed by `os`, `arch`, `engineVariants` with per-variant `downloadUrl` and `sha256`), plus declarative documentation metadata (`readmeUrl`, `changelogUrl`, or bundled `README.md` / `CHANGELOG.md`) and JSON `configSchema` (zero arbitrary third-party HTML/JS execution).
   - Configurable remote registry client defaulting to GitHub Organization `yumeshelf/addon-registry` (`DEFAULT_ADDON_REGISTRY_URL` constant), with atomic offline cache in `userData/addons/addons.json` and local installed-state index `userData/addons/installed.json` (`installedAt`, global `pinned`, `autoUpdate`, `version`, `selectedVariant`).
   - Security-hardened `SSRFValidator`, `ZipExtractor` (Zip-Slip, Zip-Bomb, DOS device name, NTFS ADS, symlink/hardlink guards), `AddonInstaller`, and `LocalArchiveImporter` (for forum/F95 local archives).
   - Headless `AddonLifecycleEngine` with **pre-launch shim file collision fail-fast** (preventing two enabled shims from overwriting the same relative path and corrupting `.yumeshelf-bak`), `.yumeshelf-session.json` lock, pre-launch rollback, reverse depth-first cleanup, startup crash recovery, and `CompanionSupervisor`.
2. **Persistence & Session Lifecycle Seams (`src/main/`):**
   - Additive `addons?: GameAddonConfig[]` field on `StoredGameRecord` (`src/main/library-state/`), preserved across rescans and logical-group actions while leaving legacy `autoTranslate` and `runInBackground` untouched; uninstalling an add-on prunes its orphaned references from non-active game records.
   - `registerSessionLifecycleHook({ onBeforeLaunch, onSessionTerminated })` (FIFO before launch with `launchArgs`/`launchEnv` merge into `ResolvedLaunchParameters`; LIFO on termination) and `isGameActive(gameKey)` on `PlaytimeSessionManager`.
   - Thin Electron host adapter in `src/main/addons/` (including guarded `autoUpdate` on registry sync when `minAppVersion` and SHA-256 pass and no active game uses the add-on) and IPC controller in `src/main/ipc/controllers/addons.controller.ts`.
3. **Unified Add-on Manager & 3-Tier Pinned Context Menu (React 19, `src/renderer/`):**
   - **Compact 3-Tier `GameCard` Context Menu:** `Add-ons` -> (`Manage Add-ons`, `Pinned Add-ons` -> checkboxes of globally pinned add-ons compatible with that game).
   - **Unified `AddonsManagerModal` (Prism + Windhawk/VS Code style):** Left vertical sidebar with:
     1. `Marketplace` (pre-filtered to the launching game's engine when opened from a game, with 1-click filter clear, name/author search, engine filter, `minAppVersion` guard, Import Local Archive).
     2. `<Game Name>` (when opened from a game: enable/disable toggles for compatible installed add-ons, global Pin toggle, running-game lock, and opt-in `"Show incompatible / all add-ons"` override for `Unknown`/misdetected games).
     3. `All Installed Add-ons` (ordered by `installedAt` ascending, earliest -> latest, with `New Version Available` badge, Update, Pin, Uninstall).
     4. `<Addon Name>` (dynamic detail view opened by clicking an add-on row outside its checkbox: header with icon, name, version, author, repo link, Install/Update/Uninstall, Pin, `Auto Update` toggle; sub-tabs `Details`, `Settings` rendered from declarative `configSchema` + `Raw JSON` toggle, and `Changelog`).

## User Stories

1. As a player, I want a unified Add-on Manager where I can browse the Marketplace (pre-filtered to my game's engine), manage a specific game's add-ons, and inspect all installed add-ons in one place.
2. As a player who installs many add-ons, I want to pin my frequently used add-ons globally so that the Game Card context menu stays compact (`Add-ons` -> `Manage Add-ons` / `Pinned Add-ons`).
3. As a player, I want to inspect an add-on's README, Changelog, and declarative Settings form inside YumeShelf without risking unsafe third-party HTML/JS execution.
4. As a player, I want YumeShelf to block conflicting shim file overwrites before launch and cleanly restore vanilla game files on exit or after a crash.

## Implementation Decisions

1. **Workspace Package (`packages/yume-addons`, `@yumeshelf/addons`):**
   - All headless domain logic resides in `packages/yume-addons/` per `AGENTS.md` and `packages/README.md` (zero Electron imports, injectable `IFileSystem`, `fetchFn`, `spawnFn`, `targetPlatform`).
   - `AddonManifest` requires `manifestVersion: 1`, `id`, `name`, `version`, `author`, `description`, `engineCompatibility` (supports `'*'` wildcard or `Array<F95EngineTag | EngineCompatibilityRule>`), `category`, `strategy: 'launch-args' | 'shim' | 'companion' | 'composite'`, and either top-level `downloadUrl`/`sha256` or `variants[]` (`os`, `arch`, `engineVariants`, `downloadUrl`, `sha256`, optional `entryPoint`/`shimFiles`).
   - Default registry constant points to `https://raw.githubusercontent.com/yumeshelf/addon-registry/main/registry.json` (overridable via DI/options and env var `YUMESHELF_ADDON_REGISTRY_URL`).
2. **Engine Compatibility Evaluation (`@yumeshelf/engine`):**
   - Export `evaluateEngineCompatibility(profileOrTag, rules): 'exact' | 'partial-unverified' | 'incompatible'` (plus boolean convenience `matchesEngineCompatibility`) from `@yumeshelf/engine` (`packages/yume-engine/src/index.ts`):
     - `'*'` returns `'exact'` for any game (including `Unknown`).
     - Specific engine tags (e.g. `['X', 'Y']`) return `'incompatible'` for engine `Z` or `Unknown`.
     - When `tag` matches but the game profile lacks `arch` or `variant` required by a rule, return `'partial-unverified'` so UI can display a warning badge rather than silently misclassifying.
3. **Launcher Safety Boundary (In Scope vs. Out of Scope):**
   - **In Scope:** Pre-launch shim target-path collision detection (`ShimFileCollisionError`), strict path containment, `.yumeshelf-bak` backup/rollback, `.yumeshelf-session.json` crash recovery, companion tree teardown, static OS/`manifestVersion`/`minAppVersion`/SHA-256 checks.
   - **Out of Scope:** In-game runtime conflicts between non-colliding add-ons (hook clashes, conflicting CLI flags, mod dependency graphs, in-game crashes).
4. **Brownfield Preservation:**
   - Existing `game.autoTranslate`, `src/main/translation/translation-service.ts`, `game.runInBackground`, and `native/background-injector/` remain untouched in 04.1; their migrations and decommissioning are owned by downstream Epics 19 and 22.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Adds Add-on Manager entry point in header/navigation, compact 3-tier `Add-ons` (`Manage Add-ons` / `Pinned Add-ons`) submenu on `GameCard`, unified `AddonsManagerModal` with sidebar tabs, and additive `addons` array on `StoredGameRecord`.

## Testing Decisions

- Headless package tests in `packages/yume-addons/tests/` using `vitest` with in-memory mocks (`MockFileSystemProvider`, mock `fetchFn`, mock DNS resolver, mock `spawnFn`).
- Main-process adapter, uninstall cleanup, guarded auto-update, and persistence tests in `src/main/` / `tests/` via `npm run test:node` and `npm run test:unit`.
- Renderer UI, sidebar navigation, Windhawk-style declarative settings form, and 3-tier `Pinned Add-ons` menu tests in `src/renderer/components/` via `vitest` with `vi.useFakeTimers()`.

## Out of Scope

- Runtime conflicts between non-colliding add-ons inside games (hook clashes, mod dependency resolution, in-game crashes; YumeShelf guarantees disk/rollback safety only).
- Arbitrary third-party HTML/JS UI plugins inside Electron renderer (all add-on UI is declarative Markdown + JSON `configSchema`).
- Batch `strategy: 'task'` queue engine, Floating Task Drawer, and Credential Vault (deferred to `04.2-addon-task-runner-and-vault`).
- Migrating or removing legacy `runInBackground` / `native/background-injector/` (deferred to `19-addon-background-chromium-and-cleanup` and `20-addon-background-win32-hook`).
- Extracting `playtime-helper` into its own package (deferred to `21-playtime-helper-package-extraction`).
- Migrating or removing legacy `game.autoTranslate` / `src/main/translation/translation-service.ts` (deferred to `22-addon-xunity-autotranslator-migration`).
- Standalone `yumeshelf/addon-rpgm-pre-translator` repository.

## Tickets

- `01` - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility (`tickets/01-scaffold-yume-addons-and-manifest-contracts.md`)
- `02` - SSRF Validator, Remote Registry, Installed Index & Hardened Archive Installer (`tickets/02-ssrf-registry-and-archive-installer.md`)
- `03` - Shim Mirroring, Collision Guard, Companion Supervisor & Crash Recovery (`tickets/03-shim-companion-lifecycle-and-recovery.md`)
- `04` - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks (`tickets/04-library-persistence-and-session-hooks.md`)
- `05` - Main Process Addon Host Adapter, Guarded Auto-Update & IPC Controller (`tickets/05-main-addon-adapter-and-ipc.md`)
- `06` - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views (`tickets/06-marketplace-ui-and-markdown-sanitizer.md`)
- `07` - `<Game Name>` Tab, `<Addon Name>` Detail/Settings View & 3-Tier Pinned Menu (`tickets/07-game-tools-ui-and-cascading-menu.md`)
