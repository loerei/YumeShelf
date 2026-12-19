# 01 — Update `xunity-autotranslator` Manifest with `itemsSchema`, `cleanOnExitDefault` & `minAppVersion`

## Epic
PRD: XUnity.AutoTranslator Wrapper v2 (Managed Items & Persistent Shim Integration)

## Status
planned

## Blocked by
- None — can start once Epic 37 (`37-addon-managed-items-and-persistent-lifecycle`) merges and `!REC` concretizes this spec

## What to Build
> **Scope Guard:** Update only manifest metadata, build/packaging manifest generator, and README documentation inside `yumeshelf/addon-xunity-autotranslator`; preserve all 4 Mono/IL2CPP (`x86`/`x64`) variants, `shimFiles`, `shimTemplates`, and `configSchema` entries verbatim.

Declare `itemsSchema` categories and `cleanOnExitDefault: false` in `yumeshelf/addon-xunity-autotranslator` so users can inspect and delete XUnity's cached translations, logs, and deployed BepInEx shim files directly from YumeShelf's **Items** tab.

- [ ] 1. **Add `itemsSchema`, `cleanOnExitDefault` & `minAppVersion` to Manifest Generator/Template**:
  - **Target Area / Seam:** Manifest template/generator script, package version metadata, and README inside `yumeshelf/addon-xunity-autotranslator` (TBD post-`!REC`).
  - Set `minAppVersion: "3.2.0"` and `cleanOnExitDefault: false`, omitting deprecated `strategy` (adopting Epic 37's strategy-free capability-based manifest).
  - Declare author-defined `itemsSchema` categories (keeping all `kind: "path"` targets strictly disjoint from `shimFiles` and `shimTemplates` targets so ownership never overlaps `deployed-shims`):
    - Cached translations (`root: "gameDir"`, `kind: "path"`, `paths: ["BepInEx/Translation"]`)
    - Runtime logs/cache if applicable (`root: "gameDir"`, `kind: "path"`, e.g. `BepInEx/LogOutput.log`, `BepInEx/cache`)
    - Deployed BepInEx/XUnity shim files (`root: "gameDir"`, `kind: "deployed-shims"`)
  - Document the new **Items** tab and persistent deployment behavior in `README.md`.

- [ ] 2. **Parity & Manifest Contract Verification**:
  - **Target Area / Seam:** Repository manifest/packaging tests in `yumeshelf/addon-xunity-autotranslator` (TBD post-`!REC`).
  - Verify all 4 variants (`mono-x64`, `mono-x86`, `il2cpp-x64`, `il2cpp-x86`) and `shimTemplates` remain intact alongside the new `itemsSchema` and `cleanOnExitDefault` fields.

## Acceptance Criteria
- [ ] Generated `manifest.json` and registry manifest omit deprecated `strategy` and declare `minAppVersion: "3.2.0"`, `cleanOnExitDefault: false`, and `itemsSchema` categories for `BepInEx/Translation` and `deployed-shims` while preserving all 4 Unity variants and `configSchema` fields.
- [ ] Manifest passes `@yumeshelf/addons` `parseAddonManifest` (`local` and `registry`) with zero validation errors.
- [ ] Execute repository build and verification commands (concretized post-`!REC`).

## Verification Command
```bash
# Exact verification command concretized post-!REC against yumeshelf/addon-xunity-autotranslator
```
