# 04 — Split Save-Editor IPC Monolith, Streamline Add-on IPC Envelopes, and Purify Shared Ring Buffer

## Epic
PRD: Typed IPC Ingress Membrane, Structured Wire Error Envelope, and Window Lifecycle Hardening

## Status
planned

## Blocked by
- `02` — Centralize IPC Ingress Membrane, Sender-Frame Guard, and Structured Error Wire Envelope

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Split Save-Editor IPC Monolith Into Focused Single-Secret Controllers**:
  - **Target Area / Seam:** Save-editor main IPC controllers and save-editor window lifecycle manager (TBD post-`!REC`)
  - Split save-folder/save-file CRUD and cancellation, save-editor batch translation/provider configuration/cache endpoints, and multi-window `BrowserWindow` creation/crash recovery into dedicated single-responsibility host modules, removing the unused console `logBuffer` capture.
- [ ] 2. **Streamline Add-on IPC Single-Envelope Handlers, Task Unsubscription & Pure `CircularRingBuffer<T>`**:
  - **Target Area / Seam:** Add-ons IPC controller, lifecycle shutdown hooks, and shared ring-buffer data structure (TBD post-`!REC`)
  - Remove unused dual positional-vs-object argument branching across add-on IPC handlers (matching preload's deterministic wire shapes), expose and wire `dispose()` to unsubscribe add-on task event listeners on quit, and separate log-line ANSI stripping/truncation from generic `CircularRingBuffer<T>` so `CircularRingBuffer<T>.push` preserves generic type `T` without mutation.
- [ ] 3. **Focused Controller & Ring-Buffer Unit Tests**:
  - **Target Area / Seam:** Save-file IPC, save-translation IPC, save-window manager, add-on IPC, and shared ring-buffer test suites (TBD post-`!REC`)
  - Verify 100% behavioral parity across split save-editor controllers, add-on listener cleanup on disposal, and pure generic `CircularRingBuffer<T>` immutability.

## Acceptance Criteria
- [ ] Save-file CRUD, save-editor translation IPC, and save-editor `BrowserWindow` management live in separate single-responsibility modules with isolated test harnesses.
- [ ] `AddonsIpcController` uses single canonical wire envelopes per channel and cleans up task subscriptions via `dispose()`, and `CircularRingBuffer<T>` no longer mutates pushed items.
- [ ] Execute automated verification command: main build, typecheck, and IPC/shared unit test suites pass.

## Verification Command
```bash
npm run build:main && npm run typecheck && npm run test:unit
```
