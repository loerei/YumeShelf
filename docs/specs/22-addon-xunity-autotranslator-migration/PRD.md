# PRD: XUnity.AutoTranslator Add-on Migration & Legacy Decommissioning (Epic 22)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `0d3dcba`
- **Upstream Prerequisite:** `04.1-addon-core-package`, `04.2-addon-host-and-ui`, `04.3-addon-task-runner-and-vault`, `19-addon-background-chromium-and-cleanup`, `20-addon-background-win32-hook`, `21-playtime-helper-package-extraction`

## Problem Statement

XUnity.AutoTranslator and BepInEx deployment is currently hardcoded inside YumeShelf (`src/main/translation/translation-service.ts`, `game.autoTranslate`, `library.controller.ts`, `GameCard.tsx`, `useLibraryActions.ts`), alongside a broken beta Pre-Translate subsystem (`src/main/translation/extractors/`, `dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, `translation:*-sync` IPCs). Keeping XUnity hardcoded duplicates archive download/extraction/shim logic now owned by `@yumeshelf/addons`, prevents independent BepInEx/XUnity updates, and runs an unauthenticated localhost HTTP proxy (`startProxy`).

At the same time, live inspection of `@yumeshelf/addons` and `AddonHostService` shows two concrete gaps that prevent a multi-variant Unity shim add-on from working out of the box:
1. `AddonHostService.selectVariantIndex` matches only host OS/arch, not the launching Unity game's actual `engineVariant` (`mono` vs `il2cpp`) and executable `arch` (`x86` vs `x64`), and `AddonLifecycleEngine.prepareLaunch` reads `shimFiles` only from the root of `installDir` (no `shimRoot` subdirectory isolation).
2. `GameAddonConfig.settings` is persisted and editable in the Add-ons UI, but `AddonLifecycleEngine` has no template rendering seam to materialize per-game `settings` (such as target language or translation endpoint) into deployed INI/config files like `BepInEx/config/AutoTranslatorConfig.ini`.

## Solution

1. **Multi-Variant Shim & Template Support (`@yumeshelf/addons` + `AddonHostService`):**
   - Extend `AddonVariantAsset` (`ShimVariantAsset` / `CompositeVariantAsset`) with optional `shimRoot?: string` (relative subdirectory inside `installDir`, strictly contained) and optional `shimTemplates?: readonly ShimTemplateSpec[]` (`{ source, target }` rendered with `{{settings.<key>}}` from `GameAddonConfig.settings` + `configSchema` defaults, validated against traversal and CRLF/NUL injection, and rolled back identically via `.yumeshelf-session.json` / `.yumeshelf-bak`).
   - Extend `AddonHostService.handleBeforeLaunch` and `selectVariantIndex` to inspect the launching executable via `YumeEngine.inspectExecutable(context.exePath)` (falling back to `mapStoredEngineToCompatibilityInput(gameRecord?.engine)`) so a single Windows x64 PC selects the exact `(mono|il2cpp, x86|x64)` variant per game and passes `GameAddonConfig.settings` into `AddonLifecycleEngine`.
2. **Standalone Org Add-on (`yumeshelf/addon-xunity-autotranslator`) + Upstream Sync CI:**
   - Package all four Windows Unity payloads (`mono-x64`, `mono-x86`, `il2cpp-x64`, `il2cpp-x86`) into a single Windows release bundle under `yumeshelf/addon-xunity-autotranslator` using `strategy: 'shim'`, `shimRoot`, `shimTemplates` (`BepInEx/config/AutoTranslatorConfig.ini`), and `configSchema` (`targetLanguage`, `fromLanguage`, `endpoint`).
   - Add a scheduled GitHub Actions workflow (`sync-upstream.yml`) in `yumeshelf/addon-xunity-autotranslator` that checks upstream `bbepis/XUnity.AutoTranslator` and `BepInEx/BepInEx` releases, rebuilds the release archive, regenerates `manifest.json` + `sha256`, publishes a new GitHub Release, and opens a PR updating `addons/xunity-autotranslator.json` in `yumeshelf/addon-registry`. Users enabling the existing per-add-on `Auto-update` toggle receive upstream XUnity/BepInEx updates through full `sha256` verification without runtime binary downloads.
3. **Lossless Migration (`schemaVersion 4 -> 5`), Conditional Auto-Install, Official Pinning & 1-to-1 Legacy Decommissioning:**
   - Bump `CURRENT_SCHEMA_VERSION` from `4` to `5`.
   - Record `pendingMigratedAddons?: string[]` on `LibraryDatabase` when migrating legacy `runInBackground === true` (`migrationM3to4`) or legacy `autoTranslate === true` (`migrationM4to5` -> `{ addonId: 'xunity-autotranslator', enabled: true }`, deleting `autoTranslate` across active and archived records).
   - Run non-blocking `addonHostService.processPendingMigratedAddons()` on startup (allowlisted exclusively to `background-chromium` and `xunity-autotranslator`; never `background-win32`; never for brand-new installations starting at `schemaVersion: 5`), retrying on subsequent startups when offline.
   - Sort official `yumeshelf/*` add-ons to the top of the Marketplace Discover tab in `AddonsManagerModal.tsx`.
   - Remove `src/main/translation/`, `TranslationSyncBanner.tsx`, legacy `toggle-auto-translate` and `translation:*-sync` / `check-support` IPCs, legacy `GameCard` buttons (`action-live-translate`, `action-pre-translate`), unused styles/locales/tests, while preserving Save Editor translation (`@yumeshelf/translator`), Bergamot offline NMT, `exposeBetaOptions` (still gates Library & Categories beta UI), language pack IPCs (`get-language-pack-manifest`, `install-language-pack`), and `AboutContent.tsx` credits.

## User Stories

1. As a player of Unity games (32-bit/64-bit, Mono/IL2CPP), I want XUnity.AutoTranslator installed once in YumeShelf and deployed cleanly per game session so that BepInEx/XUnity files do not permanently duplicate across every game folder while my translated dictionaries persist.
2. As an existing user upgrading from a legacy release with `autoTranslate` or `runInBackground` enabled, I want my per-game toggles migrated to `game.addons` and only the migrated official add-ons auto-installed automatically when online.
3. As a new user opening the Add-ons Marketplace, I want official YumeShelf add-ons listed first in Discover without any add-ons pre-installed behind my back.

## Implementation Decisions

### 1. `@yumeshelf/addons` Multi-Variant Shim & Template Contract
```ts
export interface ShimTemplateSpec {
  readonly source: string; // relative path inside installDir (or shimRoot)
  readonly target: string; // relative path inside gameDir
}

export interface AddonVariantAsset {
  readonly id?: string;
  readonly os?: readonly ('win32' | 'linux' | 'darwin')[];
  readonly arch?: readonly ('x64' | 'arm64' | 'x86')[];
  readonly engineVariant?: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly shimRoot?: string;
  readonly shimFiles?: readonly string[];
  readonly shimTemplates?: readonly ShimTemplateSpec[];
  readonly entryPoint?: string;
  readonly companionArgs?: readonly string[];
}
```
- `shimRoot`: Optional relative POSIX path inside `installDir` (no leading `/`, no `..`, no `:`/NUL, no symlinks). When present, both `shimFiles` and `shimTemplates[].source` resolve relative to `resolveCrossPlatformPath(installDir, shimRoot)` and must remain strictly contained within `installDir`.
- `shimTemplates`: Rendered during `AddonLifecycleEngine.prepareLaunch` (Phase 2 validation -> Phase 4 transactional write, guarded on `(variant?.shimFiles?.length || variant?.shimTemplates?.length)`) using `{{settings.<key>}}` placeholders resolved from `EnabledAddonInput.settings` (enforcing own-property non-`undefined` lookup via `Object.hasOwn(entry.settings, key) && entry.settings[key] !== undefined`) overlaid on `manifest.configSchema` defaults.
  - Template files are bounded by `export const MAX_SHIM_TEMPLATE_BYTES = 1_048_576;` (1 MiB), checked via `srcLstat.size > MAX_SHIM_TEMPLATE_BYTES` (and `!srcLstat.isFile()`) before reading, throwing `AddonError('ARCHIVE_LIMIT_EXCEEDED', ...)` on violation.
  - Forbidden keys (`__proto__`, `constructor`, `prototype`, `credential.*`, `secret.*`), `Object.prototype` properties (`toString`, `valueOf`, `hasOwnProperty`), and unresolved placeholders throw `AddonError('MANIFEST_INVALID' | 'ADDON_CONFIG_INVALID')`.
  - Substituted values containing `\r`, `\n`, or `\0` are rejected to prevent INI/config directive injection.
  - `target` paths participate in the exact same `seenTargets` cross-add-on collision check (`ShimFileCollisionError`), `deployedFiles`, `backedUpFiles` (`.yumeshelf-bak`), `createdDirs`, and `.yumeshelf-session.json` rollback/crash-recovery invariants as `shimFiles`.
- User translation caches (`BepInEx/Translation/**`) created during gameplay are NOT listed in `shimFiles` or `shimTemplates`, so `cleanupSession`'s `ENOTEMPTY`-tolerant `rmdir` preserves them automatically across sessions.

### 2. Per-Game Variant Resolution in `AddonHostService`
```ts
export interface GameVariantProfile {
  readonly engineVariant?: string;
  readonly gameArch?: 'x64' | 'arm64' | 'x86';
}
```
- `AddonHostServiceOptions` adds an optional injectable seam:
  ```ts
  readonly inspectExecutable?: (
    exePath: string
  ) => Promise<Pick<GameEngineProfile, 'variant' | 'arch'>>;
  ```
  defaulting to `(exePath) => YumeEngine.inspectExecutable(exePath)`.
- `AddonHostService.selectVariantIndex(record, gameProfile?)` accepts optional `GameVariantProfile`:
  - When `gameProfile` is provided AND `manifest.variants` contains per-game discriminators (any variant declaring `engineVariant` or distinct `arch` values), evaluate `(!v.os || v.os.includes(targetOs)) && (!v.engineVariant || v.engineVariant === gameProfile.engineVariant) && (!v.arch || v.arch.includes(gameProfile.gameArch ?? this.targetArch))` **before** checking `record.selectedVariant` (which is pinned at install time by `AddonInstaller.install` to the first host-matching variant, e.g. `"mono-x64"`).
  - If the per-game predicate returns `-1` (e.g., failed/unknown inspection), or when `gameProfile` is omitted or no variant declares per-game discriminators, fall back to `record.selectedVariant` (if valid) before falling back to host `(os, arch)` or `0`.
- `handleBeforeLaunch` invokes `this.inspectExecutable(context.exePath)` ONLY when at least one enabled add-on for the launching game declares multi-variant `engineVariant` or distinct `arch` variants (avoiding unnecessary PE inspection overhead for single-variant add-ons; logging a sanitized warning via `this.logger.warn` with `extractSanitizedCauseChain` before falling back to `mapStoredEngineToCompatibilityInput(gameRecord?.engine)` on failure), and passes `settings: cfg.settings` on `EnabledAddonInput`.

### 3. `LibraryDatabase` Migration (`schemaVersion 4 -> 5`) & Conditional Auto-Install
- `CURRENT_SCHEMA_VERSION = 5`.
- `LibraryDatabase` gains optional `pendingMigratedAddons?: string[]`.
- Allowlist constant: `MIGRATED_AUTO_INSTALL_ALLOWLIST = new Set(['background-chromium', 'xunity-autotranslator'])` (explicitly excludes `background-win32`).
- `migrationM3to4`: `migrateRecordRunInBackgroundToAddon` returns a boolean indicating that the record BOTH had `runInBackground === true` AND matched `CHROMIUM_BACKGROUND_COMPATIBILITY`; appends `'background-chromium'` (deduplicated) to `db.pendingMigratedAddons` only when an actual `background-chromium` entry was migrated.
- `migrationM4to5`:
  - Iterates active `db.games` and `db.archivedGames`: when `record.autoTranslate === true`, appends `{ addonId: 'xunity-autotranslator', enabled: true }` to `record.addons` (if not already present) and marks `'xunity-autotranslator'` in `db.pendingMigratedAddons`; always deletes `record.autoTranslate` from every record.
  - Deletes legacy `autoTranslate` field from `StoredGameRecord`, `continuity.ts`, `loader.ts`, `actions.ts`, `mergeCanonicalGameRecord`, and `shared/types/game.ts`.
- Startup hook (`app-lifecycle.ts` -> `addonHostService.processPendingMigratedAddons()`):
  - Runs asynchronously without blocking window creation (errors caught and logged with `sanitizeUserPaths`).
  - Reads `libraryState.getPendingMigratedAddons()`, filters strictly through `MIGRATED_AUTO_INSTALL_ALLOWLIST` and skips/clears any add-on already in `installedStore` before calling `syncCatalog()`, installs pending IDs via `this.install(id)` (checking `this.isDisposed || this.disposeAbortController.signal.aborted` before each install), logs sanitized warnings via `this.logger.warn` with `extractSanitizedCauseChain` on sync/install failures, and clears each ID via `libraryState.clearPendingMigratedAddon(addonId)` ONLY after successful install (or already-installed). Offline/transient failures leave the ID pending for the next startup.

### 4. Official Add-on Pinning in Marketplace Discover
- In `AddonsManagerModal.tsx`, `filteredMarketplaceAddons` partitions official add-ons ahead of third-party add-ons in a single $O(N)$ pass (`[...official, ...thirdParty]`) by parsing `repositoryUrl` via `new URL(repositoryUrl)` and checking `parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com' && parsed.pathname.toLowerCase().startsWith('/yumeshelf/')` (falling back to `false` on parse error), preserving catalog order within each group.

### 5. Legacy Decommissioning & Preservation Invariants
- **Remove completely:** `src/main/translation/` (`translation-service.ts`, `dictionary-lock.ts`, `extractors/`), `src/renderer/components/TranslationSyncBanner.tsx`, `tests/translation-service.test.js`, `tests/translation-service-adapters.test.js`, `.translation-sync-*` / `.translation-progress-*` CSS rules in `src/styles/update-notifications.css`, `translatorsDir` in `app-paths.ts`, `toggle-auto-translate` & `translation:{check-support,start-sync,cancel-sync,move-queue}` IPCs, `translation:status` event listener, `action-live-translate` and `action-pre-translate` menu buttons in `GameCard.tsx`, `toggle-live-tl` and `tl-sync` handlers in `useLibraryActions.ts`, and exclusively unused locale keys (`action_live_translate`, `action_pre_translate`, and `not_supported` only if unused elsewhere).
- **Preserve intact:** `@yumeshelf/translator` (Save Editor translation), Bergamot offline NMT (`bergamot.controller.ts`, `bergamot-worker-host`), `TranslationIpcController`'s language-pack handlers (`get-language-pack-manifest`, `install-language-pack`), `exposeBetaOptions` in `SettingsModal.tsx` (gates Library & Categories beta tab), and `AboutContent.tsx` credits (`XUnity.AutoTranslator`, `BepInEx`).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  1. Replaces legacy hardcoded `autoTranslate` toggle (`action-live-translate`) and `src/main/translation/translation-service.ts` with the Marketplace `xunity-autotranslator` add-on inside `GameCardAddonsSubmenu` / `AddonsManagerModal`.
  2. Removes the broken legacy beta Pre-Translate feature (`action-pre-translate`, `src/main/translation/extractors/`, `dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, `translation:{check-support,start-sync,cancel-sync,move-queue}`, `translation:status`).
  3. Adds conditional startup auto-install of migrated official add-ons (`background-chromium`, `xunity-autotranslator`) exclusively for upgrading users with migrated legacy flags, while brand-new installations start with zero pre-installed add-ons.
  4. Sorts official `yumeshelf/*` add-ons first in the Marketplace Discover tab (`AddonsManagerModal.tsx`).

## Testing Decisions

- **Headless package tests (`packages/yume-addons/tests/`):** `manifest-parser.test.ts`, `lifecycle-engine.test.ts`, and `xunity-shim-parity.test.ts` covering `shimRoot` containment/symlink rejection, `shimTemplates` `{{settings.<key>}}` substitution, CRLF/NUL injection rejection, `.yumeshelf-bak` backup/restore, crash recovery, and preservation of untracked user files (`BepInEx/Translation/**`) on `cleanupSession`.
- **Main-process unit tests:** `addon-host-service.test.ts` (per-game Unity `mono`/`il2cpp` + `x86`/`x64` variant selection, `processPendingMigratedAddons` allowlist/idempotency/offline retry), `migrations.test.ts` (`migrationM4to5` lossless migration, deduplication, `pendingMigratedAddons`, cold-start zero pending), `app-lifecycle.test.ts`.
- **Renderer tests:** `AddonsManagerModal.test.tsx` (official add-ons pinned first in Discover), `GameCard.test.tsx`, `useLibraryActions.test.ts`, `NotificationProvider.test.tsx` (zero stale legacy translation hooks).
- **Regression guard:** Full `pnpm run typecheck && pnpm --filter @yumeshelf/addons test && pnpm run build:preload && pnpm run build:main && pnpm run build:vite && pnpm run test:unit` confirming Save Editor translation (`@yumeshelf/translator`) and Bergamot NMT suites remain 100% green.

## Out of Scope

- Save Editor translation (`@yumeshelf/translator`, Epic 17) and Bergamot offline NMT (Epic 18).
- Rebuilding game Pre-Translation as a standalone `strategy: 'task'` add-on (deferred post-release).
- Persistent `YUMESHELF_ADDON_DATA_DIR`, >2 GB archive limits, external local executable paths, and registry auto-merge automation (tracked in Epic 23 `23-addon-platform-heavy-tools-and-registry-ops`).
- Pre-installing any add-on for brand-new users or auto-installing `background-win32`.

## Tickets

Critical path: `01 -> 02 -> 03.1 -> 03.2`

- `01` — Per-Game Shim Variant Selection, `shimRoot`, & `shimTemplates` (`tickets/01-shim-multivariant-and-templates.md`)
- `02` — Package `yumeshelf/addon-xunity-autotranslator` Bundle, Upstream Sync CI & Registry Entry (`tickets/02-xunity-addon-manifest-and-packaging.md`)
- `03.1` — Migrate `game.autoTranslate`, Conditional Startup Auto-Install & Official Pinning (`tickets/03.1-migrate-autotranslate-and-startup-autoinstall.md`)
- `03.2` — Decommission Legacy Translation Subsystem, UI & Stale IPCs (`tickets/03.2-decommission-legacy-translation.md`)
