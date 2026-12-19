# 02 — Centralize IPC Ingress Membrane, Sender-Frame Guard, and Structured Error Wire Envelope

## Epic
PRD: Typed IPC Ingress Membrane, Structured Wire Error Envelope, and Window Lifecycle Hardening

## Status
planned

## Blocked by
- `01` — Reconcile Shared IPC/Game DTO Contracts, Prune Dead Channels, and Type Main Composition Root

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Centralized IPC Router Ingress Validation & Uniform Sender-Frame Enforcement**:
  - **Target Area / Seam:** Main-process IPC router, sender-frame verifier, and MultiOS path-containment validator (TBD post-`!REC`)
  - Centralize `assertAllowedSenderFrame` and schema ingress validation in the IPC router wrapper so all IPC controllers enforce frame-origin verification, null-safe payload parsing (eliminating unhandled rejections on malformed `invoke` and `send` calls), debug-log message size caps, and VFS-backed platform-aware library path containment checks.
- [ ] 2. **Unified Structured IPC Error Envelope Preserving Domain Error Codes**:
  - **Target Area / Seam:** Shared IPC error wire codec, main IPC controllers, and renderer error consumers (TBD post-`!REC`)
  - Standardize IPC error serialization so typed domain error codes (`AddonErrorCode`, `SaveCodecError`, `TranslationErrorCode`, `I18nErrorCode`, `LibraryErrorCode`) and structured metadata (`actualBytes`, `limitBytes`) cross IPC intact without bespoke string prefixes or regex unwrapping, and eliminate mixed throw-vs-`{ ok: false }` behavior within the same channel family.
- [ ] 3. **Adversarial IPC Ingress & Error-Code Round-Trip Tests**:
  - **Target Area / Seam:** IPC router and controller security/error contract test suites (TBD post-`!REC`)
  - Test untrusted sender-frame rejection, `null`/primitive/oversized payload handling across all registered IPC channels, and lossless domain error-code propagation to renderer consumers.

## Acceptance Criteria
- [ ] Every registered IPC channel enforces sender-frame validation and fail-fast ingress parsing without throwing unhandled main-process exceptions on malformed inputs.
- [ ] Typed package error codes cross IPC intact without regex scraping of Electron error wrapper strings.
- [ ] Execute automated verification command: main build, strict typecheck, and IPC controller/renderer error-handling test suites pass.

## Verification Command
```bash
npm run build:main && npm run typecheck && npm run test:unit
```
