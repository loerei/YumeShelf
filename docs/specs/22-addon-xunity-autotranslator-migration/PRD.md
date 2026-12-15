# PRD: XUnity.AutoTranslator Add-on Migration & Legacy Decommissioning (Epic 22)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `d5215e5`
- **Upstream Prerequisite:** `04.1-addon-core-package` + `04.2-addon-host-and-ui`

## Problem Statement

XUnity.AutoTranslator and BepInEx deployment is currently hardcoded inside YumeShelf (`src/main/translation/translation-service.ts`, `game.autoTranslate` across `library-state`, `library.controller.ts`, `GameCard.tsx`, and `useLibraryActions.ts`). Keeping it hardcoded duplicates download/extraction/shim deployment logic that now belongs to Epic 04.1's Add-on Platform and prevents independent updates to BepInEx/XUnity compatibility bundles.

## Solution

1. **Standalone Org Add-on (`yumeshelf/addon-xunity-autotranslator`):** Package XUnity.AutoTranslator + BepInEx Mono/IL2CPP (`x86`/`x64`) deployment as a `strategy: 'shim'` add-on registered in `yumeshelf/addon-registry`, leveraging `04.1`'s `AddonLifecycleEngine` for transactional shim deployment, `.yumeshelf-bak` backup, rollback on exit, and crash recovery.
2. **Lossless Migration, Conditional Auto-Install & 1-to-1 Legacy Decommissioning:**
   - Migrate persisted `game.autoTranslate === true` records in `games.json` into `game.addons` (`{ addonId: 'xunity-autotranslator', enabled: true, config: {} }`) and remove `game.autoTranslate`.
   - Record `pendingMigratedAddons` during legacy migrations (`background-chromium` from Epic 19 and `xunity-autotranslator` from Epic 22) ONLY when at least one game had the corresponding legacy flag enabled, and auto-install those add-ons from `yumeshelf/addon-registry` on startup when online (with retry if offline). Never auto-install `background-win32` (always opt-in), and never pre-install add-ons for brand-new users.
   - Prioritize/pin official add-ons at the top of the Marketplace Discover tab.
   - Remove `src/main/translation/translation-service.ts`, all legacy XUnity IPC/UI toggles, and the broken legacy beta Pre-Translate code (`src/main/translation/extractors/`, `src/main/translation/dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, and IPC channels `translation:check-support` / `translation:start-sync` / `translation:cancel-sync` / `translation:move-queue`), while preserving `AboutContent.tsx` / `@yumeshelf/engine` credits cleanly.

## User Stories

1. As a player of Unity games, I want XUnity.AutoTranslator managed as a standard Marketplace add-on so that BepInEx/XUnity updates ship independently and deploy/revert safely per session.
2. As an existing user with `autoTranslate` enabled on games, I want my per-game setting migrated automatically to `game.addons` without losing configuration.

## Implementation Decisions

- Add-on manifest and release packaging live in standalone repository `yumeshelf/addon-xunity-autotranslator` indexed in `yumeshelf/addon-registry`.
- Core YumeShelf performs 1-to-1 decommissioning of `src/main/translation/translation-service.ts`, `game.autoTranslate`, and the broken legacy Pre-Translate subsystem (`src/main/translation/extractors/`, `dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, `translation:check-support` / `start-sync` / `cancel-sync` / `move-queue`) while preserving all non-XUnity translation features (Save Editor translation in `@yumeshelf/translator` and Bergamot offline NMT remain untouched).
- Conditional migration auto-install (`pendingMigratedAddons`) covers only `background-chromium` and `xunity-autotranslator` for upgrading users whose library migrated at least one game using the legacy flag; `background-win32` stays manual opt-in and new installations start with zero pre-installed add-ons.
- Marketplace Discover tab sorts/pins official add-ons first so new users discover them without pre-installing binaries.

## Upstream Assumptions

- `04.1-addon-core-package` + `04.2-addon-host-and-ui` provides `strategy: 'shim'`, `EngineCompatibilityRule` (`variants: ['mono', 'il2cpp']`, `arch: ['x86', 'x64']`), `AddonLifecycleEngine` rollback/crash recovery, and `game.addons` persistence.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Replaces legacy hardcoded `autoTranslate` toggle on `GameCard` and `src/main/translation/translation-service.ts` with the Marketplace `xunity-autotranslator` add-on inside `GameCardAddonsSubmenu` / `GameAddonsModal`; removes the broken legacy beta Pre-Translate feature (`extractors/`, `dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, `translation:*` sync IPCs); adds conditional background auto-install of migrated official add-ons (`background-chromium`, `xunity-autotranslator`) for upgrading users; and pins official add-ons at the top of the Marketplace Discover tab.

## Testing Decisions

- Migration tests verifying `game.autoTranslate === true` -> `game.addons` (`xunity-autotranslator`), deduplication, and deletion of legacy `autoTranslate` field.
- Full decommissioning check confirming zero broken imports or stale `autoTranslate` toggles while Save Editor translation (`@yumeshelf/translator`) remains 100% green.

## Out of Scope

- Save Editor translation (`@yumeshelf/translator`, Epic 17) and Bergamot offline NMT (Epic 18).
- Rebuilding game Pre-Translation as a standalone `strategy: 'task'` add-on (`yumeshelf/addon-rpgm-pre-translator` or similar — deferred to a post-release epic rather than porting broken legacy code).
- Pre-installing any add-on for brand-new users or auto-installing `background-win32`.

## Tickets

- `01` - Package `yumeshelf/addon-xunity-autotranslator` Shim Manifest & Variant Rules (`tickets/01-xunity-addon-manifest-and-packaging.md`)
- `02` - Migrate `game.autoTranslate` & Decommission Legacy `translation-service.ts` (`tickets/02-migrate-and-decommission-legacy-xunity.md`)
