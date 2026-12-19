# PRD: Typed IPC Ingress Membrane, Structured Wire Error Envelope, and Window Lifecycle Hardening

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`

## Problem Statement
Once headless domain logic is consolidated into `@yumeshelf/engine`, `@yumeshelf/translator`, `@yumeshelf/i18n`, and `@yumeshelf/library`, the remaining Electron host transport and window-management layer still exhibits five systemic defects across IPC seams and lifecycle management:
1. **`any`-Typed Composition Root & Drifted Shared IPC DTO Contracts:** Main-process dependency-injection bags and startup wiring use `any` across host adapters, while shared preload/renderer DTO declarations include open `[key: string]: unknown` index bags and drifted field names (such as icon fit metadata, update event phase payloads, and runtime game size/icon fields), hiding broken unexposed IPC channels and forcing defensive property sniffing in renderer views.
2. **Disconnected Startup Update Preferences:** User preferences for automatic/notify/off application updates and language-pack updates are written exclusively to browser `localStorage`, while renderer bootstrap invokes the main-process startup channel with an empty options payload, causing main-process startup background checks to ignore user update settings on every launch.
3. **Asymmetric IPC Ingress Security & Four Incompatible Error-Wire Schemes:** Only newer IPC controllers enforce sender-frame origin verification and strict argument parsing, while older controllers destructure unvalidated arguments (risking unhandled rejections), write uncapped debug log payloads, and rely on synchronous host filesystem checks without injectable seams. Furthermore, thrown errors across IPC lose typed package error codes (or require bespoke string/regex prefix encodings across four incompatible schemes).
4. **Multi-Concern IPC Controller Monoliths:** The save-editor IPC controller combines five disjoint responsibilities and mutable state maps (folder dialogs/overrides, save-file CRUD and load cancellation, batch translation jobs and provider secret configuration, multi-window crash recovery, and an unexposed console ring buffer), while the add-ons IPC controller carries unused dual positional-vs-object argument branches across eighteen handlers and lacks task-listener disposal.
5. **Module-Global Window State & Startup Isolation Bypasses:** Main window creation relies on module-scoped mutable singletons, registers an `ipcMain` listener at module import time, reads raw persisted JSON synchronously from disk instead of querying the library configuration port, leaks duplicate session/quit listeners across window recreations, and lacks macOS `activate` window recreation handling.

## Solution
Establish a single-source, strictly typed Electron IPC and window-lifecycle host architecture:
1. Reconcile shared IPC and game DTO contracts with main-process producer shapes, delete dead/unexposed IPC channels, remove all open `[key: string]: unknown` index bags, and eliminate remaining `any` types across the main-process composition root and startup coordinator.
2. Elevate application-update and language-pack-update mode preferences into the persisted backend library configuration (with a one-time idempotent renderer migration from legacy browser storage) so main-process startup enforces user update policies natively without relying on untyped renderer bootstrap arguments.
3. Build a centralized IPC router ingress membrane enforcing uniform sender-frame origin checks, canonical identifier/payload parsing, debug-log payload length bounds, VFS-backed MultiOS path containment checks, and a unified structured IPC result/error envelope that preserves typed error codes from `@yumeshelf/engine`, `@yumeshelf/translator`, `@yumeshelf/addons`, `@yumeshelf/i18n`, and `@yumeshelf/library` without string-regex scraping.
4. Split the save-editor IPC controller into single-responsibility controllers (save-file/folder operations, save-translation orchestration, and save-editor window management), streamline add-on IPC handlers to deterministic single-shape preload envelopes with proper teardown disposal, and purify generic shared collection utilities (removing log-specific string mutation from the generic ring buffer).
5. Encapsulate main-window and tray lifecycle inside an instance-scoped controller with zero import-time IPC side effects, async startup diagnostics, configuration hydration via the library configuration port, deterministic listener teardown, and macOS `activate` window recreation.

## User Stories
1. As a YumeShelf user configuring App Updates or Language Pack Updates to `off` or `notify`, I want startup checks to honor my selected update mode reliably on every launch.
2. As a YumeShelf maintainer adding or modifying IPC channels, I want compile-time DTO verification across main, preload, and renderer with uniform sender-frame security and preserved domain error codes.
3. As a macOS or multi-window desktop user, I want clean window recreation on dock activation and leak-free listener lifecycles without synchronous disk stalls on window creation.

## Implementation Decisions
- **Single-Source Typed IPC Contracts:** Shared channel map defines request parameter tuples and response envelopes consumed simultaneously by main-process IPC router registration and preload `contextBridge` exposure (`0` `any`, zero open index bags).
- **Structured Discriminated Error Wire Contract:** Standardize fallible IPC invocations on a typed discriminated result envelope (`{ ok: true, data }` / `{ ok: false, code, message, meta? }`) or canonical structured wire codec so package error codes cross Electron IPC intact without custom regex parsers.
- **Centralized Router Ingress Guard:** Every IPC handler passes through sender-frame validation and schema parsing before reaching host adapters.
- **Backend Ownership of Startup Update Modes:** Persist `appUpdatesMode` and `languagePackUpdatesMode` in backend library configuration (`'automatic' | 'notify' | 'off'`), migrating existing browser-stored values once on upgrade.

## Upstream Assumptions
> *(Required under `!FUT` / `Spec Depth: HORIZON`; reconcile via `!REC` after upstream package extractions land)*
- `@yumeshelf/engine`, `@yumeshelf/translator`, `@yumeshelf/addons`, `@yumeshelf/i18n`, `@yumeshelf/library`, and `@yumeshelf/playtime` expose finalized TypeScript public interfaces, typed error classes (`readonly code`), and canonical identifier/update-key validators.
- Electron host core paths, atomic JSON persistence, and encrypted secret vaults from `PRD 29` and updater contracts from `PRD 34` are landed on the target baseline.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Remove dead/unexposed IPC channels that have zero preload or renderer callers.
  - Persist `appUpdatesMode` and `languagePackUpdatesMode` in backend library configuration (migrated transparently from existing browser storage) so startup update checks actually respect user settings.
  - Standardize IPC error transport to preserve structured error codes across main, preload, and renderer seams, retiring regex-based error-string scraping.
  - Recreate the main window on macOS `activate` when zero windows are open.

## Testing Decisions
- **Contract & Security Seam Tests:** Verify sender-frame rejection, malformed payload rejection (preventing unhandled promise rejections on `send` and `invoke` channels), debug-log size capping, structured error-code preservation across IPC, startup update-mode enforcement (`off` / `notify` / `automatic`), and instance-isolated window/tray lifecycle creation and teardown without module-global state resets.

## Out of Scope
- Normalizing renderer in-memory entity stores or decomposing large React settings/grid view hierarchies (covered by `PRD 36`).

## Tickets
- `01` — Reconcile Shared IPC/Game DTO Contracts, Prune Dead Channels, and Type Main Composition Root (`tickets/01-reconcile-ipc-dtos-and-type-composition-root.md`)
- `02` — Centralize IPC Ingress Membrane, Sender-Frame Guard, and Structured Error Wire Envelope (`tickets/02-centralize-ipc-ingress-and-error-envelope.md`)
- `03` — Persist Startup Update-Mode Policies in Backend Config and Wire One-Time Preference Migration (`tickets/03-restore-startup-update-mode-preferences.md`)
- `04` — Split Save-Editor IPC Monolith, Streamline Add-on IPC Envelopes, and Purify Shared Ring Buffer (`tickets/04-split-save-editor-ipc-and-streamline-controllers.md`)
- `05` — Encapsulate Instance-Scoped Main Window Controller and macOS `activate` Lifecycle (`tickets/05-encapsulate-main-window-lifecycle.md`)
