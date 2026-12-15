# 02 - Migrate `game.autoTranslate` & Decommission Legacy `translation-service.ts`

## Epic
PRD: XUnity.AutoTranslator Add-on Migration & Legacy Decommissioning (Epic 22)

## Status
planned

## Blocked by
- `01` - Package `yumeshelf/addon-xunity-autotranslator` Shim Manifest & Variant Rules

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Preserve Save Editor translation (`@yumeshelf/translator`) and `AboutContent.tsx` credits.

- [ ] 1. **Persist Migration (`game.autoTranslate -> game.addons`) & Conditional Auto-Install**:
  - **Target Area / Seam:** `src/main/library-state/` migrations, `src/main/addons/addon-host-service.ts`, & Discover tab sorting in `AddonsManagerModal` (TBD post-!REC)
  - Synthesize `{ addonId: 'xunity-autotranslator', enabled: true, config: {} }` when `game.autoTranslate === true` (if absent), strip the legacy `autoTranslate` property across disk and in-memory records, record `pendingMigratedAddons` (`background-chromium` and/or `xunity-autotranslator` only when >=1 game migrated from the corresponding legacy flag; never `background-win32`, never for new users) for background install on startup when online (with offline retry), and pin official add-ons at the top of the Marketplace Discover tab.
- [ ] 2. **Decommission Legacy XUnity Service, Toggle UI & Broken Pre-Translate Code**:
  - **Target Area / Seam:** `src/main/translation/` (`translation-service.ts`, `dictionary-lock.ts`, `extractors/`), `src/main/ipc/controllers/{library,translation}.controller.ts`, `TranslationSyncBanner.tsx`, `GameCard.tsx`, `useLibraryActions.ts` (TBD post-!REC)
  - Remove legacy `translation-service.ts` XUnity deployment code, `toggleAutoTranslate` legacy wiring, hardcoded `GameCard` `autoTranslate` toggle, and all broken legacy beta Pre-Translate code (`extractors/`, `dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, `translation:check-support` / `start-sync` / `cancel-sync` / `move-queue`), updating affected unit tests cleanly.

## Acceptance Criteria
- [ ] Persisted `game.autoTranslate: true` records migrate losslessly to `game.addons` without duplicating entries; upgrading users with migrated `runInBackground` or `autoTranslate` games auto-install only those migrated official add-ons (with offline retry), while new users start with zero pre-installed add-ons and official add-ons appear pinned first in Discover.
- [ ] Legacy XUnity deployment code and broken legacy Pre-Translate code (`extractors/`, `dictionary-lock.ts`, `queueDeepSync`, `TranslationSyncBanner.tsx`, `translation:*` sync IPCs) are removed with zero broken references while Save Editor translation and Bergamot NMT tests remain green.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite` (exact commands finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite
```
