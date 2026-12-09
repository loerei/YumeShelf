# 02 - SSRF Validator, Remote Registry, Installed Index & Hardened Archive Installer

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
- `01` - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **SSRF Socket & URL Validator**:
  - **Files:** **[NEW]** [ssrf-validator.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/ssrf-validator.ts)
  - Implement `SSRFValidator` with injectable `dnsResolver`, rejecting non-`https:` protocol downgrades and private/loopback/link-local/reserved IPv4, IPv6, and IPv4-mapped IPv6 ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `::1/128`, `fc00::/7`, `fe80::/10`, `::ffff:0:0/96`, etc.).
- [ ] 2. **Remote Registry Client, Offline Cache & Installed Index (`installed.json`)**:
  - **Files:** **[NEW]** [registry.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/registry.ts), **[NEW]** [installed-store.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/installed-store.ts)
  - Export `DEFAULT_ADDON_REGISTRY_URL = 'https://raw.githubusercontent.com/yumeshelf/addon-registry/main/registry.json'` (overridable via options/env).
  - Fetch, parse via `parseAddonManifest`, and persist `{ version: 1, lastSyncedAt, addons }` atomically (`.tmp` -> `fsync` -> `rename`), falling back cleanly to cached registry when offline.
  - Implement `InstalledAddonStore` persisting `installed.json` atomically with `installedAt` (sorted ascending earliest -> latest), global `pinned: boolean`, `autoUpdate: boolean`, `version`, and `selectedVariant`.
- [ ] 3. **Hardened Zip Extractor, Variant Resolver, Installer & Local Archive Importer**:
  - **Files:** **[NEW]** [zip-extractor.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/zip-extractor.ts), **[NEW]** [installer.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/installer.ts), **[MODIFY]** [src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Enforce Zip-Slip path containment, Windows DOS device name & NTFS ADS (`:`) rejection, symlink/hardlink rejection, and Zip-Bomb bounds (max 2 GB uncompressed, max 10,000 entries, max 100:1 ratio) using non-blocking decompression.
  - Implement `AddonInstaller` enforcing `minAppVersion` check (rejecting installs/updates when `currentAppVersion < minAppVersion`), resolving matching `variants[]` asset for target `os`/`arch`, verifying SHA-256, staging atomically (`.staging_<id>_<ts>` -> target swap), updating `InstalledAddonStore`, and supporting `LocalArchiveImporter` and `uninstall(id)`.
- [ ] 4. **Security & Installer Unit Test Suite**:
  - **Files:** **[NEW]** [ssrf-validator.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/ssrf-validator.test.ts), **[NEW]** [registry.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/registry.test.ts), **[NEW]** [installer.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/installer.test.ts)
  - Test private/mapped IP blocking, offline cache fallback, `minAppVersion` rejection, variant selection, `installedAt` ascending order, `pinned`/`autoUpdate` persistence, Zip-Slip/DOS-name/symlink/ratio rejection, SHA-256 mismatch rollback, and local archive import.

## Acceptance Criteria
- [ ] `SSRFValidator` blocks all loopback, RFC1918, link-local, CGNAT, and IPv4-mapped IPv6 addresses and protocol downgrades.
- [ ] `AddonInstaller` rejects add-ons whose `minAppVersion` exceeds `currentAppVersion`, resolves OS/arch variants, verifies SHA-256, and updates `installed.json` atomically.
- [ ] `ZipExtractor` rejects Zip-Slip, DOS device filenames, NTFS ADS, symlinks, and Zip-Bomb overflows without leaving partial staging directories.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/addons test`.

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons test
```
