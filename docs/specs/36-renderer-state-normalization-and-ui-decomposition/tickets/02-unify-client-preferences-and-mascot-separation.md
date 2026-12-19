# 02 — Unify `UiPreferencesStore`, Standalone `save-editor.tsx` Migration, and Pure Mascot State Separation

## Epic
PRD: Renderer State Normalization, Client Preferences Unification, and View Module Decomposition

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Centralized Versioned `UiPreferencesStore` & Standalone Save Editor Migration Bootstrap**:
  - **Target Area / Seam:** Renderer client-storage migration runner, custom-order storage, collapsed-folder storage, Save Editor pinned-field storage, and standalone Save Editor entrypoint (TBD post-`!REC`)
  - Consolidate duplicated `schemaVersion` envelope validation, future-version write protection, and monotonic `*_corrupt_*` quarantine logic into a single reusable typed client-preferences storage module, run `migrateUiPreferences` during standalone `save-editor.tsx` bootstrap (removing dead `StandaloneMountOptions.controllerFactory`), and move runtime legacy-array fallback shims exclusively into startup migration.
- [ ] 2. **Decouple Pure Mascot State Machine From WebAudio/Storage & Eliminate Triplicated Standalone Mascot State**:
  - **Target Area / Seam:** Mascot domain state machine, mascot WebAudio adapter, `MascotProvider`, `MascotWidget`, and Mascot settings tab (TBD post-`!REC`)
  - Split pure mascot finite-state transitions and shuffled-deck index calculation (returning `{ index, nextDeck }` purely without mutating `localStorage` inline) from static `.mp3` asset imports and `AudioContext`/`HTMLAudioElement` playback adapters, and make `MascotProvider` the single source of truth for mascot preferences and recovery timers (removing duplicated standalone fallback state machines from `MascotWidget` and `SettingsModal`).
- [ ] 3. **Client Storage Migration & Pure Mascot Reducer Tests**:
  - **Target Area / Seam:** UI storage migration, standalone Save Editor entrypoint, and mascot state/provider test suites (TBD post-`!REC`)
  - Test corrupt-envelope quarantine, future-schema write preservation, standalone Save Editor preference migration on boot, and pure mascot state transitions without browser `AudioContext` mocks.

## Acceptance Criteria
- [ ] Versioned `localStorage` envelope parsing and quarantine reside in one shared client-preferences module, and standalone `save-editor.tsx` executes `migrateUiPreferences` before mounting.
- [ ] Pure mascot state transitions have zero static media imports, zero `localStorage` side effects, and zero WebAudio DOM dependencies, and `MascotProvider` is the sole owner of mascot runtime state.
- [ ] Execute automated verification command: strict TypeScript typecheck, Vite build, and renderer Vitest suites pass.

## Verification Command
```bash
npm run typecheck && npm run build:vite && npm run test:vitest
```
