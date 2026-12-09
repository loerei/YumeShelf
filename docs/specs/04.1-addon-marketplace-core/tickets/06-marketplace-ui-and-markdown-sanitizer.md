# 06 - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
- `05` - Main Process Addon Host Adapter, Guarded Auto-Update & IPC Controller

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Sanitized External-Link Guard on `MarkdownLite`**:
  - **Files:** **[MODIFY]** [MarkdownLite.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/MarkdownLite.tsx), **[MODIFY]** [MarkdownLite.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/MarkdownLite.test.tsx)
  - Enforce strict `https:`/`http:` URL scheme allowlist (blocking `javascript:`, `file:`, `data:`, `shell:`) and zero raw HTML injection when rendering third-party add-on descriptions, READMEs, and Changelogs.
- [ ] 2. **Unified `AddonsManagerModal` Sidebar Shell, `Marketplace` & `All Installed Add-ons` Views**:
  - **Files:** **[NEW]** [AddonsManagerModal.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.tsx), **[NEW]** [AddonsMarketplaceTab.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsMarketplaceTab.tsx), **[NEW]** [AddonsInstalledTab.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsInstalledTab.tsx), **[MODIFY]** [Header.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/Header.tsx), **[MODIFY]** [en.json](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), **[MODIFY]** [vi.json](file:///d:/Projects/YumeShelf/src/locales/builtins/vi.json), **[MODIFY]** [ja.json](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), **[MODIFY]** [zh.json](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), **[MODIFY]** [ko.json](file:///d:/Projects/YumeShelf/src/locales/builtins/ko.json)
  - Build left vertical sidebar supporting: `Marketplace`, optional `<Game Name>` slot (wired in Ticket 07), `All Installed Add-ons`, and dynamic `<Addon Name>` detail tab slot (wired in Ticket 07).
  - **`Marketplace` tab:** Pre-filters by the launching game's engine when opened from a game context menu (with 1-click clear chip), supports search by name/author and engine filter, skeleton loading, offline cache banner, `minAppVersion` incompatible lock notice, install progress states, and "Import Local Archive" button.
  - **`All Installed Add-ons` tab:** Lists all installed add-ons sorted by `installedAt` ascending (earliest -> latest), displaying `New Version Available` badge, Update, global Pin, and Uninstall actions; clicking a row opens `<Addon Name>`.
  - Add 5-locale i18n keys (`en`, `vi`, `ja`, `zh`, `ko`) with zero hardcoded English strings.
- [ ] 3. **Manager Shell, Marketplace & Installed Tab Tests**:
  - **Files:** **[NEW]** [AddonsManagerModal.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.test.tsx)
  - Verify pre-filtered engine chip + clear, name/author search, `minAppVersion` disabled state, `installedAt` ascending ordering, `New Version Available` badge, offline banner, and XSS-safe markdown rendering.

## Acceptance Criteria
- [ ] `AddonsManagerModal` opens from Header or game context menu, pre-filters `Marketplace` by game engine when provided, and lists `All Installed Add-ons` oldest-to-newest with update badges.
- [ ] Dangerous URI schemes in rendered markdown are blocked and all 5 builtin locale files contain matching i18n keys.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit`.

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit
```
