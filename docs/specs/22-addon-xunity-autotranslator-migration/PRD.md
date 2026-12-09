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
2. **Lossless Migration & 1-to-1 Legacy Decommissioning:** Migrate persisted `game.autoTranslate === true` records in `games.json` into `game.addons` (`{ id: 'xunity-autotranslator', enabled: true, config: {} }`), remove `game.autoTranslate`, remove `src/main/translation/translation-service.ts` and legacy IPC/UI toggles, and preserve `AboutContent.tsx` / `@yumeshelf/engine` credits cleanly.

## User Stories

1. As a player of Unity games, I want XUnity.AutoTranslator managed as a standard Marketplace add-on so that BepInEx/XUnity updates ship independently and deploy/revert safely per session.
2. As an existing user with `autoTranslate` enabled on games, I want my per-game setting migrated automatically to `game.addons` without losing configuration.

## Implementation Decisions

- Add-on manifest and release packaging live in standalone repository `yumeshelf/addon-xunity-autotranslator` indexed in `yumeshelf/addon-registry`.
- Core YumeShelf performs 1-to-1 decommissioning of `src/main/translation/translation-service.ts` and `game.autoTranslate` only after verifying migration parity and preserving all non-XUnity translation features (Save Editor translation in `@yumeshelf/translator` and Bergamot offline NMT remain untouched).

## Upstream Assumptions

- `04.1-addon-core-package` + `04.2-addon-host-and-ui` provides `strategy: 'shim'`, `EngineCompatibilityRule` (`variants: ['mono', 'il2cpp']`, `arch: ['x86', 'x64']`), `AddonLifecycleEngine` rollback/crash recovery, and `game.addons` persistence.

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: Replaces legacy hardcoded `autoTranslate` toggle on `GameCard` and `src/main/translation/translation-service.ts` with the Marketplace `xunity-autotranslator` add-on inside `GameCardAddonsSubmenu` / `GameAddonsModal`.

## Testing Decisions

- Migration tests verifying `game.autoTranslate === true` -> `game.addons` (`xunity-autotranslator`), deduplication, and deletion of legacy `autoTranslate` field.
- Full decommissioning check confirming zero broken imports or stale `autoTranslate` toggles while Save Editor translation (`@yumeshelf/translator`) remains 100% green.

## Out of Scope

- Save Editor translation (`@yumeshelf/translator`, Epic 17) and Bergamot offline NMT (Epic 18).
- RPG Maker pre-translation CLI (`yumeshelf/addon-rpgm-pre-translator`).

## Tickets

- `01` - Package `yumeshelf/addon-xunity-autotranslator` Shim Manifest & Variant Rules (`tickets/01-xunity-addon-manifest-and-packaging.md`)
- `02` - Migrate `game.autoTranslate` & Decommission Legacy `translation-service.ts` (`tickets/02-migrate-and-decommission-legacy-xunity.md`)
