# 02 - Migrate `game.autoTranslate` & Decommission Legacy `translation-service.ts`

## Epic
PRD: XUnity.AutoTranslator Add-on Migration & Legacy Decommissioning (Epic 22)

## Status
planned

## Blocked by
- `01` - Package `yumeshelf/addon-xunity-autotranslator` Shim Manifest & Variant Rules

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Preserve Save Editor translation (`@yumeshelf/translator`) and `AboutContent.tsx` credits.

- [ ] 1. **Persist Migration (`game.autoTranslate -> game.addons`)**:
  - **Target Area / Seam:** `src/main/library-state/` migrations, loader, continuity & actions (TBD post-!REC)
  - Synthesize `{ id: 'xunity-autotranslator', enabled: true, config: {} }` when `game.autoTranslate === true` (if absent), and strip the legacy `autoTranslate` property across disk and in-memory records.
- [ ] 2. **Decommission Legacy XUnity Service & Toggle UI**:
  - **Target Area / Seam:** `src/main/translation/translation-service.ts`, `src/main/ipc/controllers/library.controller.ts`, `GameCard.tsx`, `useLibraryActions.ts` (TBD post-!REC)
  - Remove legacy `translation-service.ts` XUnity deployment code, `toggleAutoTranslate` legacy wiring, and hardcoded `GameCard` `autoTranslate` toggle, updating affected unit tests cleanly.

## Acceptance Criteria
- [ ] Persisted `game.autoTranslate: true` records migrate losslessly to `game.addons` without duplicating entries.
- [ ] Legacy XUnity deployment code is removed with zero broken references while Save Editor translation and Bergamot NMT tests remain green.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite` (exact commands finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite
```
