# 03 — Persist Startup Update-Mode Policies in Backend Config and Wire One-Time Preference Migration

## Epic
PRD: Typed IPC Ingress Membrane, Structured Wire Error Envelope, and Window Lifecycle Hardening

## Status
planned

## Blocked by
- `01` — Reconcile Shared IPC/Game DTO Contracts, Prune Dead Channels, and Type Main Composition Root

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Backend Library Configuration Ownership of `appUpdatesMode` & `languagePackUpdatesMode`**:
  - **Target Area / Seam:** Library configuration schema (`@yumeshelf/library`), main startup coordinator, and settings update controls (TBD post-`!REC`)
  - Add validated `appUpdatesMode` (`'automatic' | 'notify' | 'off'`, default `'notify'`) and `languagePackUpdatesMode` (`'automatic' | 'notify' | 'off'`, default `'automatic'`) fields to backend library configuration, and update main-process startup to read these modes directly from resolved library configuration during boot and background update triggers.
- [ ] 2. **One-Time Idempotent Renderer Migration From Legacy Browser Storage**:
  - **Target Area / Seam:** Renderer bootstrap flow and Settings Updates tab controller (TBD post-`!REC`)
  - Migrate any existing `yumeshelf_app_updates_pref` / `yumeshelf_language_pack_updates_pref` values from browser `localStorage` into backend `updateLibraryConfig` once on first boot, and update Settings -> Updates controls to read and persist modes through backend library configuration while preserving identical UXUI.
- [ ] 3. **End-to-End Startup Update Policy Tests**:
  - **Target Area / Seam:** Startup bootstrap, renderer bootstrap, and Settings Updates integration tests (TBD post-`!REC`)
  - Verify setting App Updates or Language Pack Updates to `'off'`, `'notify'`, or `'automatic'` persists across restarts, migrates pre-existing `localStorage` preferences cleanly, and suppresses or triggers startup network checks accordingly.

## Acceptance Criteria
- [ ] User selections for App Updates and Language Pack Updates (`'automatic' | 'notify' | 'off'`) are persisted in backend library configuration and enforced by main-process startup on every launch.
- [ ] Existing user preferences stored in legacy `localStorage` keys migrate automatically on first launch without data loss.
- [ ] Execute automated verification command: package tests, main build, typecheck, and startup/settings test suites pass.

## Verification Command
```bash
npm run build:main && npm run typecheck && npm run test:unit
```
