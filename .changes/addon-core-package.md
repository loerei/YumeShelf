---
bump: minor
---
- [addons] Added headless `@yumeshelf/addons` workspace package (`packages/yume-addons/`) with writable VFS (`IAddonFileSystem`), `AddonError` taxonomy, versioned `AddonManifest` parsing/SemVer utilities, SSRF-guarded registry/installer and streaming `ZipExtractor`, 4-phase shim lifecycle with collision detection and crash recovery, and `CompanionSupervisor`.
- [engine] Added `evaluateEngineCompatibility` and `matchesEngineCompatibility` (`packages/yume-engine/src/rules/compatibility.ts`) for profile, variant, and architecture matching across add-on rules.
