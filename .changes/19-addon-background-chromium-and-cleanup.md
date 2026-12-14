---
bump: minor
---

- Staged the zero-binary `background-chromium` (`strategy: 'launch-args'`) add-on manifest, registry entry, and documentation under `docs/addons/background-chromium/` for Chromium/NW.js engines (`RPG Maker MV`, `RPG Maker MZ`, `HTML`), with automated manifest, compatibility, and launch-args lifecycle tests.
- Added `schemaVersion` 3 -> 4 library migration converting `game.runInBackground === true` on compatible Chromium/NW.js engines into `{ addonId: 'background-chromium', enabled: true }` in `game.addons` (covering `games`, `archivedGames`, and multi-step `v1 -> v4` upgrades) and stripping `runInBackground` from all records.
- Removed the legacy C++ DLL injector (`native/background-injector/`), `injectRunInBackgroundDll`, `toggle-run-in-background` IPC/preload wiring, `runInBackground` fields, `GameCard` legacy toggle, and `action_background_run` locale keys across all 5 locales.
