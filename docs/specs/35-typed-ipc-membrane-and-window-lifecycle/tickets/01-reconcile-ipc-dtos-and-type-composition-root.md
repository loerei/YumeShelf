# 01 — Reconcile Shared IPC/Game DTO Contracts, Prune Dead Channels, and Type Main Composition Root

## Epic
PRD: Typed IPC Ingress Membrane, Structured Wire Error Envelope, and Window Lifecycle Hardening

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Canonical Shared Channel & DTO Contract Alignment**:
  - **Target Area / Seam:** Shared IPC type contracts, preload adapter, and shared game entity DTOs (TBD post-`!REC`)
  - Align shared DTO shapes with actual main-process runtime payloads (including icon fit/source fields, update status phase payloads, and runtime game entry size/icon metadata), remove open `[key: string]: unknown` index bags, and prune dead/unexposed IPC handlers that have zero preload callers.
- [ ] 2. **Eliminate `any` Across Main Composition Root, Startup Coordinator, and Host Adapters**:
  - **Target Area / Seam:** Electron main entrypoint, startup bootstrapper, IPC registration options, and runtime lifecycle wiring (TBD post-`!REC`)
  - Replace all remaining `any` parameter/property types across main-process dependency-injection interfaces with concrete package and host adapter contracts, removing redundant pass-through methods and unused placeholder bags in startup coordination.
- [ ] 3. **Compile-Time & Contract Parity Suite**:
  - **Target Area / Seam:** Main IPC registration and preload contract verification tests (TBD post-`!REC`)
  - Verify 1-to-1 channel registration parity between main IPC controllers and preload `ElectronAPI` methods with zero `any` types across `src/main/` and `src/shared/`.

## Acceptance Criteria
- [ ] Zero explicit `any` types or open `[key: string]: unknown` DTO index bags remain across main-process composition, startup, IPC options, preload, and shared DTO definitions.
- [ ] Dead unexposed IPC handlers are removed, and shared DTO contracts match main-process runtime payloads without requiring downstream property-sniffing casts.
- [ ] Execute automated verification command: full workspace package builds, main compilation, strict TypeScript typecheck, and IPC/bootstrap unit test suites pass.

## Verification Command
```bash
npm run build:main && npm run build:preload && npm run typecheck && npm run test:unit
```
