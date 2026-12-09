# 04 - `<Game Name>` Tab, `<Addon Name>` Detail/Settings View & 3-Tier Pinned Menu

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
- `02` - Main Process Add-on Host Adapter, Guarded Auto-Update & IPC Controller
- `03` - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Preserve existing `GameCard` context menu items (`autoTranslate`, `runInBackground`, etc.).

- [ ] 1. **`<Game Name>` Tab inside `AddonsManagerModal` (Prism-Style)**:
  - **Target Area / Seam:** `AddonsManagerModal` game tab (TBD post-!REC)
  - Render compatible installed add-ons for the selected game (with `'partial-unverified'` warning badge when game `arch`/`variant` is unknown), enable/disable checkboxes, global Pin toggle, running-game lock with tooltip, and opt-in `"Show incompatible / all add-ons"` override for `Unknown`/misdetected games.
  - Clicking an add-on row outside its checkbox/buttons opens `<Addon Name>` in the sidebar.
- [ ] 2. **`<Addon Name>` Detail, Declarative Settings & Changelog Tab (Windhawk / VS Code Style)**:
  - **Target Area / Seam:** `AddonsManagerModal` detail & declarative settings tabs (TBD post-!REC)
  - Header: icon, name, version, author, validated repo/homepage link, Install/Update/Uninstall, global Pin toggle, and `Auto Update` checkbox.
  - Sub-tabs (declarative only, zero arbitrary add-on HTML/JS): `Details` (sanitized `MarkdownLite`), `Settings` (auto-rendered switches/selects/inputs from `configSchema` + `Raw JSON` toggle with validation), and `Changelog` (sanitized `MarkdownLite`).
- [ ] 3. **Compact 3-Tier `Add-ons` Submenu on `GameCard`**:
  - **Target Area / Seam:** `GameCard` context menu & submenu component (TBD post-!REC)
  - Tier 1: `Add-ons` -> Tier 2: `Manage Add-ons` (opens `<Game Name>` tab) and `Pinned Add-ons` flyout -> Tier 3: checkboxes for globally pinned add-ons compatible with this game (locked while active; compact empty state if none pinned).

## Acceptance Criteria
- [ ] `GameCard` context menu renders `Add-ons` -> `Manage Add-ons` / `Pinned Add-ons` -> pinned checkboxes without dumping unpinned add-ons, preserving all existing menu items.
- [ ] Clicking an add-on row in `<Game Name>` or `All Installed Add-ons` opens `<Addon Name>` with sanitized Details/Changelog and declarative `configSchema` Settings + `Raw JSON` mode.
- [ ] All add-on toggles lock cleanly while the target game is active.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node && pnpm run build:vite
```
