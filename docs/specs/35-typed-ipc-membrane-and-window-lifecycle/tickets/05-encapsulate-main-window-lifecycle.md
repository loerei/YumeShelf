# 05 — Encapsulate Instance-Scoped Main Window Controller and macOS `activate` Lifecycle

## Epic
PRD: Typed IPC Ingress Membrane, Structured Wire Error Envelope, and Window Lifecycle Hardening

## Status
planned

## Blocked by
- `01` — Reconcile Shared IPC/Game DTO Contracts, Prune Dead Channels, and Type Main Composition Root
- `02` — Centralize IPC Ingress Membrane, Sender-Frame Guard, and Structured Error Wire Envelope

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Instance-Scoped `MainWindowController` Without Module Globals, Import-Time IPC, or Raw DB Reads**:
  - **Target Area / Seam:** Main window/tray controller, app IPC controller, and app lifecycle coordinator (TBD post-`!REC`)
  - Encapsulate tray, minimize-to-tray preference, quitting flag, and active `BrowserWindow` state inside an instance-scoped `MainWindowController` (removing module-global variables and `_resetMainWindowStateForTesting`), relocate `set-minimize-to-tray` from top-level module scope into `AppIpcController`, and read `minimizeToTray` and `autoLaunch` via `libraryState.resolveLibraryConfig()` instead of synchronous raw `fs.readFileSync(paths.dbFile)` calls.
- [ ] 2. **Listener Cleanup, Async Startup Probes & macOS `activate` Window Recreation**:
  - **Target Area / Seam:** Main window session/quit listeners, startup path diagnostics, and `darwin` app lifecycle (TBD post-`!REC`)
  - Attach `session.defaultSession.webRequest.onHeadersReceived` once per session (not once per window creation), unsubscribe window-scoped quit handlers on close, convert synchronous startup writability temp-file probes to async non-blocking diagnostics, and register `app.on('activate')` to recreate the main window on macOS when `BrowserWindow.getAllWindows().length === 0`.
- [ ] 3. **Hermetic Window/Tray Lifecycle Tests**:
  - **Target Area / Seam:** Main window and app-lifecycle unit test suites (TBD post-`!REC`)
  - Test `MainWindowController` instantiation, tray minimize/close transitions, CSP header registration idempotence across multiple window creations, and `darwin` `activate` window recreation without `vi.hoisted` import-order hacks.

## Acceptance Criteria
- [ ] Main window management has zero module-global mutable state, zero import-time `ipcMain` registrations, and zero synchronous raw `library_db.json` file reads.
- [ ] Recreating the main window (including on macOS `activate`) never duplicates `onHeadersReceived` or `before-quit` listeners.
- [ ] Execute automated verification command: main build, typecheck, and window/lifecycle unit test suites pass.

## Verification Command
```bash
npm run build:main && npm run typecheck && npm run test:unit
```
