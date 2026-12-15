# 01 — Persistent Add-on Data Directory & Heavy-Tool Runtime Seams

## Epic
PRD: Add-on Platform Heavy-Tool Runtime & Registry Automation (Epic 23)

## Status
planned

## Blocked by
None — can start after Epic 22 merges into `main` and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Persistent Per-Add-on Data Directory (`YUMESHELF_ADDON_DATA_DIR`)**:
  - **Target Area / Seam:** `@yumeshelf/addons` (`AddonInstaller`, `CompanionSupervisor`, `TaskRunnerService`) & `src/main/addons/addon-host-service.ts` (TBD post-`!REC`)
  - Provision a strictly contained per-add-on persistent directory outside `addons/<addonId>/` (`addon-data/<addonId>/`), expose it via reserved host env var `YUMESHELF_ADDON_DATA_DIR` (stripped against case-insensitive manifest/user collisions), and guarantee `AddonInstaller` upgrades preserve its contents intact.
- [ ] 2. **Heavy-Tool Archive & External Local Executable Binding**:
  - **Target Area / Seam:** `@yumeshelf/addons` (`ZipExtractor`, `manifest-parser`, `AddonInstaller`) & Add-on Config UI (TBD post-`!REC`)
  - Design and enforce safe opt-in mechanisms for multi-GB tools: configurable uncompressed archive limits with disk-space pre-checks, and/or optional user-selected external executable path binding so thin companion/task wrappers can reuse a pre-installed local tool (e.g., LunaTranslator) without duplicating binaries in AppData while preserving existing `.bat`/`.cmd` and path safety invariants.

## Acceptance Criteria
- [ ] Upgrading an installed add-on replaces `addons/<addonId>/` atomically while preserving all files inside `addon-data/<addonId>/`.
- [ ] Companion and task processes receive `YUMESHELF_ADDON_DATA_DIR` as a reserved host environment variable with case-insensitive collision protection.
- [ ] Heavy-tool archive/external-path options pass strict safety and containment validation without breaking existing `manifestVersion: 1` add-ons.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/addons test && pnpm run typecheck && pnpm run test:unit` (exact commands finalized post-`!REC`).

## Verification Command
```bash
pnpm --filter @yumeshelf/addons test && pnpm run typecheck && pnpm run test:unit
```
