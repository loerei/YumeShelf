# 03 - Floating Task Drawer, Action Input Popover & Credential Modal

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

## Status
planned

## Blocked by
- `01` - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue
- `02` - Generalized Addon Credential Vault & Secret Redaction

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Floating Task Drawer & Play-Button Conflict Guard**:
  - **Target Area / Seam:** Renderer shell overlay & `GameCard` action controls (TBD post-!REC)
  - Hydrate active/queued tasks on mount, stream throttled progress updates, provide Cancel control, and guard game launches while a task is mutating that game.
- [ ] 2. **Action Input Popover & Credential Configuration Modal**:
  - **Target Area / Seam:** `GameCardAddonsSubmenu`, `GameAddonsModal`, and 5-locale builtin strings (TBD post-!REC)
  - Render dynamic `inputSchema` popover before dispatching parameterized actions and provide a credential modal for add-ons declaring `credentialsSchema`.

## Acceptance Criteria
- [ ] Users can run, monitor, and cancel queued add-on tasks while continuing to browse the library.
- [ ] Parameterized actions and credential-backed add-ons render localized forms with full 5-locale parity.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run build:vite` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run build:vite
```
