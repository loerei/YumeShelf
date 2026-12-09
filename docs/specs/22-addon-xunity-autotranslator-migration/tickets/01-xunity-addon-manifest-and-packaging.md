# 01 - Package `yumeshelf/addon-xunity-autotranslator` Shim Manifest & Variant Rules

## Epic
PRD: XUnity.AutoTranslator Add-on Migration & Legacy Decommissioning (Epic 22)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` + `04.2-addon-host-and-ui` lands and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Standalone Shim Manifest & Variant Matrix (`mono`/`il2cpp`, `x86`/`x64`)**:
  - **Target Area / Seam:** Standalone repo `yumeshelf/addon-xunity-autotranslator` & `yumeshelf/addon-registry` (TBD post-!REC)
  - Author `strategy: 'shim'` manifest(s) and `configSchema` (target language, translator endpoint) matching Unity Mono/IL2CPP and x86/x64 engine profiles via `@yumeshelf/engine`.
- [ ] 2. **Shim Lifecycle & Rollback Verification**:
  - **Target Area / Seam:** `@yumeshelf/addons` lifecycle integration tests (TBD post-!REC)
  - Verify BepInEx/XUnity shim deployment mirrors cleanly into `gameDir`, preserves user translation caches/configs, and reverts vanilla files on session termination and crash recovery.

## Acceptance Criteria
- [ ] `xunity-autotranslator` manifest validates via `parseAddonManifest` and matches Unity variant/arch profiles accurately.
- [ ] Shim deployment and rollback preserve existing game files cleanly.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/addons test` (exact commands finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons test
```
