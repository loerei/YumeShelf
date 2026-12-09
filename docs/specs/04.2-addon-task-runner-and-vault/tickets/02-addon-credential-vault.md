# 02 - Generalized Addon Credential Vault & Secret Redaction

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.2)

## Status
planned

## Blocked by
- `01` - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Multi-Tenant Encrypted Credential Vault**:
  - **Target Area / Seam:** `src/main/addons/` credential vault + shared `safeStorage` seam from Epic 17 (TBD post-!REC)
  - Persist per-addon credentials encrypted via Electron `safeStorage` (with documented fallback and `0o600` permissions + atomic rename), exposing only boolean configured status over IPC.
- [ ] 2. **Env-Only Secret Injection & Log/Event Redaction**:
  - **Target Area / Seam:** Task runner / companion spawn adapter + IPC broadcaster (TBD post-!REC)
  - Inject decrypted secrets into spawned add-on processes exclusively via declared environment variables (`envVar` or `YUMESHELF_CREDENTIAL_<KEY>`) and redact secret values before logging or IPC broadcast.

## Acceptance Criteria
- [ ] Plaintext credentials are never written to disk, never passed in CLI argv, and never leaked in logs or IPC payloads.
- [ ] Per-addon credentials can be set, checked (`configured` boolean), and deleted cleanly.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm run test:unit && pnpm run test:node` (exact test targets finalized post-!REC).

## Verification Command
```bash
pnpm run typecheck && pnpm run test:unit && pnpm run test:node
```
