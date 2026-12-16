# PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `367155c`
- **Upstream Prerequisite:** `04.1-addon-core-package` (landed at `367155c`)

## Problem Statement

Once Epic 04.1 lands the headless `@yumeshelf/addons` core package, YumeShelf still needs to persist per-game add-on configurations, bind launch/exit lifecycle hooks into `PlaytimeSessionManager`, expose a validated Electron IPC bridge with guarded auto-updates, and give players a unified, scalable UI for browsing the marketplace, toggling add-ons per game, inspecting documentation/settings, and keeping the `GameCard` context menu compact even when dozens of add-ons are installed.

## Solution

Wire the headless `@yumeshelf/addons` engine into YumeShelf's Electron main process and React 19 renderer without disturbing legacy `autoTranslate` or `runInBackground`:

1. **Persistence & Session Lifecycle Seams (`src/main/`):**
   - Additive `addons?: GameAddonConfig[]` on `StoredGameRecord` (and `engine?: string | null` + `addons?: GameAddonConfig[]` on `GameEntry`), preserved, normalized via `normalizeGameAddons`, and deduplicated by `addonId` (with `isSafeRecordKey` and `existing` persisted precedence) across rescans, logical-group merges, and migrations; uninstalling an add-on prunes orphaned references across both `db.games` and `db.archivedGames` so future reinstalls or archive restores never auto-re-enable stale entries. Exposed via `createLibraryState` `serializedQueue` wrappers (`setGameAddonConfig`, `removeGameAddonConfig`, `pruneAddonFromAllGames`).
   - `registerSessionLifecycleHook(hook: SessionLifecycleHook): () => void` (FIFO `onBeforeLaunch` merging `launchArgs`/`launchEnv` into `ResolvedLaunchParameters`, with per-`gameKey` concurrent-launch guard and LIFO rollback of completed prefix `[0 .. i-1]` on failure; LIFO `onSessionTerminated` awaited outside `sessionQueue` after committing `currentGameState` with per-hook error isolation) and `isGameActive(gameKey)` on `PlaytimeSessionManager`.
2. **Thin Electron Host Adapter, Guarded Auto-Update & IPC (`src/main/`):**
   - Thin host service instantiating `@yumeshelf/addons` against `userData/addons` and `app.getVersion()`, running startup crash recovery on `app.whenReady()` and teardown on `before-quit`.
   - Guarded `autoUpdate` on registry sync (updating installed add-ons with `autoUpdate: true` only when `minAppVersion <= app.getVersion()`, SHA-256 verifies, and no active game session uses that add-on), active-game lock on uninstall/toggle/config mutation, safe doc fetching (`addons:get-doc(addonId, docType)` resolving local `README.md`/`CHANGELOG.md` via `realpath` + `isStrictlyContained` or falling back to manifest-pinned remote URLs via `SSRFValidator` + `safeFetch` with `Content-Length` pre-check and `<= 1_048_576` byte stream cap), `addons:import-archive` via main-process `dialog.showOpenDialog`, main-process engine compatibility evaluation (`mapStoredEngineToCompatibilityInput` + `evaluateEngineCompatibility` from `@yumeshelf/engine` returning `EngineCompatibilityResult`: `'exact' | 'partial-unverified' | 'incompatible'`), `addons:list-catalog` returning `{ addons, lastSyncedAt, offline }`, and validated IPC (`assertAllowedSenderFrame`) + preload bridge.
3. **Unified Add-on Manager & 3-Tier Pinned Context Menu (React 19, `src/renderer/`):**
   - **Compact 3-Tier `GameCard` Context Menu:** `Add-ons` -> (`Manage Add-ons`, `Pinned Add-ons` -> checkboxes of globally pinned add-ons compatible with that game).
   - **Unified `AddonsManagerModal` (Prism + Windhawk/VS Code style):** Left vertical sidebar with:
     1. `Marketplace`: pre-filtered to the launching game's engine when opened from a game (with 1-click filter clear), name/author search, engine filter, `minAppVersion` guard, offline cache banner, Import Local Archive.
     2. `<Game Name>`: when opened from a game, lists compatible installed add-ons with enable/disable checkboxes, `'partial-unverified'` warning badge, global Pin toggle, running-game lock, and opt-in `"Show incompatible / all add-ons"` override for `Unknown`/misdetected games.
     3. `All Installed Add-ons`: ordered by `installedAt` ascending (earliest -> latest), with `New Version Available` badge, Update, global Pin, and Uninstall.
     4. `<Addon Name>`: dynamic detail view opened by clicking an add-on row outside its checkbox/buttons; header (icon, name, version, author, repo link, Install/Update/Uninstall, Pin, `Auto Update` toggle) and declarative sub-tabs (`Details` via sanitized `MarkdownLite`, `Settings` rendered from `configSchema` + `Raw JSON` toggle, and `Changelog` via sanitized `MarkdownLite`; zero arbitrary third-party HTML/JS execution).
     5. **Bottom Sidebar `Request Add-on for a Tool` & `Sent Requests`:** Form (`Tool Name`, `https:`/`http:`-validated `Link`, optional free-text `Target Game Engine(s)`, `Description` capped at `<= 1500` chars for OS/browser URL length safety, plus 4 optional `Yes`/`No` toggle questions defaulting to unselected = `Unknown`) that constructs a pre-filled `https://github.com/yumeshelf/addon-registry/issues/new` URL via `new URL(...)` + `searchParams.set(...)` and opens it via `shell.openExternal` (zero backend/OAuth), persisting the record locally in a versioned `sent-requests.json` envelope (`{ schemaVersion: 1, requests: SentRequestRecord[] }`, via `createSerializedQueue`, `writeAtomicJson`, and `quarantineCorruptFile`, where `SentRequestRecord` is `{ id, toolName, toolUrl, createdAt, searchIssueUrl, issueUrl? }`). `Sent Requests` lists submitted drafts with **Find on GitHub** (`issues?q=is:issue+in:title+<toolName>`), optional manual `issueUrl` attach/edit, and delete.

## User Stories

1. As a player, I want a unified Add-on Manager where I can browse the Marketplace (pre-filtered to my game's engine), toggle a specific game's add-ons, and manage all installed add-ons in one place.
2. As a player who installs many add-ons, I want to pin my frequently used add-ons globally so the Game Card context menu stays compact (`Add-ons` -> `Manage Add-ons` / `Pinned Add-ons`).
3. As a player, I want to inspect an add-on's README, Changelog, and declarative Settings form inside YumeShelf without risking unsafe third-party HTML/JS execution.
4. As a player, I want to request a new add-on for an external tool directly from the Add-on Manager via a pre-filled GitHub Issue draft and track my sent requests locally.

## Implementation Decisions

- Keep `src/main/addons/` strictly as a thin Electron host adapter delegating all domain logic to `@yumeshelf/addons` per `AGENTS.md`.
- Keep IPC controller (`src/main/ipc/`) and its sole renderer consumer (`AddonsManagerModal` + `GameCardAddonsSubmenu`) in the same epic so wire DTOs and UI state co-optimize cleanly during `!REC` and deep review.
- Enforce strict `https:`/`http:` URL scheme allowlist and zero raw HTML injection in `MarkdownLite` when rendering third-party add-on descriptions, READMEs, and Changelogs.
- Maintain full 5-file locale parity (`en`, `ja`, `zh` in `src/locales/builtins/`, plus `language-packs/packs/vi.json` and `language-packs/templates/en.sample.json` verified by `locale-strings.test.ts`) with zero hardcoded English strings.
- Leave legacy `game.autoTranslate`, `src/main/translation/translation-service.ts`, `game.runInBackground`, and `native/background-injector/` untouched (owned by Epics 19 and 22).

## Upstream Assumptions

- Resolved at `367155c`: `@yumeshelf/addons` (`AddonManifest`, `InstalledAddonRecord`, `GameAddonConfig`, `AddonRegistryClient`, `InstalledAddonStore`, `AddonInstaller`, `LocalArchiveImporter`, `SSRFValidator`, `safeFetch`, `AddonLifecycleEngine`, `CompanionSupervisor`, `IAddonFileSystem`, `NodeAddonFileSystem`, `InMemoryAddonFileSystem`, `AddonError`, `compareSemver`, `parseAddonManifest`) and `@yumeshelf/engine` (`evaluateEngineCompatibility`, `formatEngineName`) are landed on `epic/addons-platform` (with `EngineCompatibilityProfile` widening and `mapStoredEngineToCompatibilityInput` added in `@yumeshelf/engine` alongside `formatEngineName`).
- `src/main/library-state/` atomic persistence (`schemaVersion: 3`, `StoredGameRecord`) and `src/main/playtime-session-manager.ts` launch pipeline (`ResolvedLaunchParameters`) remain the authoritative seams in `src/main/`.
- `tsconfig.main.json`, `vitest.config.ts`, `vite.config.ts`, and `.github/workflows/test.yml` will be updated in Ticket 01 to include `@yumeshelf/addons` in `paths`, `references`, `resolve.alias`, `ban-engine-runtime-in-renderer`, and CI build/test steps before `compile:main`.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Adds Add-on Manager entry point in header/navigation, compact 3-tier `Add-ons` (`Manage Add-ons` / `Pinned Add-ons`) submenu on `GameCard`, unified `AddonsManagerModal` with vertical sidebar tabs, and additive `addons` array on `StoredGameRecord`.

## Testing Decisions

- Main-process persistence, uninstall pruning, `PlaytimeSessionManager` FIFO/LIFO hooks, guarded `autoUpdate`, and IPC validation tests via `npm run test:node` and `npm run test:unit`.
- Renderer `AddonsManagerModal`, Windhawk declarative settings + `Raw JSON` sync, `MarkdownLite` XSS guard, and 3-tier `Pinned Add-ons` menu tests via `vitest` with `vi.useFakeTimers()`.

## Out of Scope

- Headless `@yumeshelf/addons` core package implementation (owned by `04.1-addon-core-package`).
- Arbitrary third-party HTML/JS UI plugins inside Electron renderer (all add-on UI is declarative Markdown + JSON `configSchema`).
- Batch `strategy: 'task'` queue engine, Floating Task Drawer, and Credential Vault (deferred to `04.3-addon-task-runner-and-vault`).
- Migrating or removing legacy `runInBackground` / `native/background-injector/` (deferred to `19-addon-background-chromium-and-cleanup` and `20-addon-background-win32-hook`).
- Extracting `playtime-helper` into its own package (deferred to `21-playtime-helper-package-extraction`).
- Migrating or removing legacy `game.autoTranslate` / `src/main/translation/translation-service.ts` (deferred to `22-addon-xunity-autotranslator-migration`).

## Tickets

- `01` - `game.addons` Persistence, Uninstall Cleanup & `PlaytimeSessionManager` Hooks (`tickets/01-library-persistence-and-session-hooks.md`)
- `02` - Main Process Add-on Host Adapter, Guarded Auto-Update & IPC Controller (`tickets/02-main-addon-adapter-and-ipc.md`)
- `03` - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views (`tickets/03-addons-manager-modal-and-marketplace-ui.md`)
- `04` - `<Game Name>` Tab, `<Addon Name>` Detail/Settings View & 3-Tier Pinned Menu (`tickets/04-game-tab-addon-detail-and-pinned-menu.md`)
