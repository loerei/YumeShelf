# 07 - `<Game Name>` Tab, `<Addon Name>` Detail/Settings View & 3-Tier Pinned Menu

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
- `05` - Main Process Addon Host Adapter, Guarded Auto-Update & IPC Controller
- `06` - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Preserve existing `GameCard` context menu items (`autoTranslate`, `runInBackground`, etc.).

- [ ] 1. **`<Game Name>` Tab inside `AddonsManagerModal` (Prism-Style)**:
  - **Files:** **[NEW]** [AddonsGameTab.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsGameTab.tsx), **[MODIFY]** [AddonsManagerModal.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.tsx)
  - Render compatible installed add-ons for the selected game (showing `'partial-unverified'` warning badge when game `arch`/`variant` is unknown), enable/disable checkboxes, global Pin toggle, disabled state with tooltip while the game is running, and an explicit `"Show incompatible / all add-ons"` toggle for `Unknown` or misdetected games.
  - Clicking an add-on row (outside its checkbox/buttons) opens the dynamic `<Addon Name>` tab in the sidebar.
- [ ] 2. **`<Addon Name>` Detail, Declarative Settings & Changelog Tab (Windhawk / VS Code Style)**:
  - **Files:** **[NEW]** [AddonDetailTab.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonDetailTab.tsx), **[NEW]** [AddonSettingsForm.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonSettingsForm.tsx)
  - Header: icon, name, version, author, homepage/repo link (validated `https:`/`http:`), Install/Update/Uninstall button, global Pin toggle, and `Auto Update` checkbox.
  - Sub-tabs (declarative only, zero arbitrary add-on HTML/JS): `Details` (sanitized `MarkdownLite` from bundled `README.md` or `readmeUrl`), `Settings` (auto-rendered switches/selects/inputs from `configSchema` + `Raw JSON` toggle with validation), and `Changelog` (sanitized `MarkdownLite` from bundled `CHANGELOG.md` or `changelogUrl`).
- [ ] 3. **Compact 3-Tier `Add-ons` Submenu on `GameCard`**:
  - **Files:** **[MODIFY]** [GameCard.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.tsx), **[NEW]** [GameCardAddonsSubmenu.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCardAddonsSubmenu.tsx)
  - Tier 1: `Add-ons`.
  - Tier 2 (2 items): `Manage Add-ons` (opens `AddonsManagerModal` on `<Game Name>` tab) and `Pinned Add-ons` flyout.
  - Tier 3: checkboxes for globally pinned add-ons compatible with this game (disabled with tooltip while game is active; compact empty state if none pinned).
- [ ] 4. **Deterministic UI & Menu Tests**:
  - **Files:** **[NEW]** [AddonsGameAndDetailTabs.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsGameAndDetailTabs.test.tsx), **[NEW]** [GameCardAddonsSubmenu.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCardAddonsSubmenu.test.tsx)
  - Test `<Game Name>` compatibility filtering (`X+Y` vs `Z`, `"Show incompatible / all"` override), `<Addon Name>` Details/Settings/Raw-JSON/Changelog tabs + `Auto Update`/Pin toggles, and 3-tier `Manage Add-ons` / `Pinned Add-ons` menu behavior with `vi.useFakeTimers()`.

## Acceptance Criteria
- [ ] `GameCard` context menu renders `Add-ons` -> `Manage Add-ons` / `Pinned Add-ons` -> pinned checkboxes without dumping unpinned add-ons, preserving all existing menu items.
- [ ] Clicking an add-on row in `<Game Name>` or `All Installed Add-ons` opens `<Addon Name>` with sanitized Details/Changelog and declarative `configSchema` Settings + `Raw JSON` mode.
- [ ] All add-on toggles lock cleanly while the target game is active.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite`.

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite
```
