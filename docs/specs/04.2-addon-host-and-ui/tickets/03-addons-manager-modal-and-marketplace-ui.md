# 03 - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
- `02` - Main Process Add-on Host Adapter, Guarded Auto-Update & IPC Controller

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Sanitized External-Link Guard on `MarkdownLite`**:
  - **Target Area / Seam:** Renderer `MarkdownLite` component & tests (TBD post-!REC)
  - Enforce strict `https:`/`http:` URL scheme allowlist (blocking `javascript:`, `file:`, `data:`, `shell:`) and zero raw HTML injection for third-party add-on descriptions, READMEs, and Changelogs.
- [ ] 2. **Unified `AddonsManagerModal` Sidebar Shell, `Marketplace` & `All Installed Add-ons` Views**:
  - **Target Area / Seam:** Renderer modals (`AddonsManagerModal`), Header entry point, and 5-locale builtin JSONs (`en`, `vi`, `ja`, `zh`, `ko`) (TBD post-!REC)
  - Build left vertical sidebar supporting `Marketplace`, optional `<Game Name>` slot, `All Installed Add-ons`, and dynamic `<Addon Name>` detail tab slot.
  - **`Marketplace` tab:** Pre-filters by launching game's engine when opened from a game (with 1-click clear chip), name/author search, engine filter, skeleton loading, offline cache banner, `minAppVersion` lock notice, install progress, and "Import Local Archive".
  - **`All Installed Add-ons` tab:** Ordered by `installedAt` ascending (earliest -> latest), displaying `New Version Available` badge, Update, global Pin, and Uninstall; clicking a row opens `<Addon Name>`.
  - **Bottom Sidebar `Request Add-on for a Tool` & `Sent Requests`:** Render a bottom-pinned `Request Add-on for a Tool` button opening a form with fields in this exact order:
    1. `Tool Name` (required text input)
    2. `Link` (required `https:`/`http:`-validated URL input)
    3. `Target Game Engine(s)` (optional free-text input, no forced tags; may pre-fill from the launching game's detected engine when opened from a game context menu)
    4. `Description` (textarea capped at `<= 1500` chars for OS/browser URL length safety)
    5. Optional triage questions preceded by helper copy `"Please answer any of these if possible, you can leave anything you don't know unanswered:"` (each row renders the question on the left and a compact 2-button `[ Yes ] [ No ]` toggle pair on the right, both unselected by default = `Unknown`, clicking the active button again deselects back to `Unknown`; serialized into the GitHub Issue Markdown body as `Yes` / `No` / `Unknown`; authoritative English source copy for `en.json` and issue body):
       - `You are this tool's developer and will work with us on Github Issue.`
       - `This tool's source code is publicly available.`
       - `This tool is generally downloadable using well-known APIs (e.g., Github Release) without restriction.`
       - `This tool is paywalled.`
    Submitting opens the pre-filled GitHub Issue draft (`https://github.com/yumeshelf/addon-registry/issues/new?labels=addon-request&title=Add-on Request for <Tool Name>&body=...`) via IPC/`shell.openExternal` and saves a local record (`{ id, toolName, toolUrl, createdAt, searchIssueUrl, issueUrl? }`). Provide a `Sent Requests` sub-view listing persisted requests with **Find on GitHub** (`issues?q=is:issue+in:title+<toolName>`), manual `issueUrl` attach/edit, and delete.
  - Maintain 5-locale i18n parity with zero hardcoded English strings.

## Acceptance Criteria
- [ ] `AddonsManagerModal` opens from Header or game context menu, pre-filters `Marketplace` by game engine when provided, and lists `All Installed Add-ons` oldest-to-newest with update badges.
- [ ] `Request Add-on for a Tool` validates `Link` (`https:`/`http:`) and `Description` length (`<= 1500`), opens the pre-filled GitHub Issue URL, and persists entries viewable/editable/deletable in `Sent Requests`.
- [ ] Dangerous URI schemes in rendered markdown are blocked and all 5 builtin locale files contain matching i18n keys.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit
```
