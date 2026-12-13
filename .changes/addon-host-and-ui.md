---
bump: minor
---
- [addons] Integrated `@yumeshelf/addons` into the Electron main process via `AddonHostService` (startup crash recovery, guarded `autoUpdate`, active-game mutation locks, safe local/remote doc retrieval, and `SentRequestsStore`), validated IPC (`AddonsIpcController`), and preload bridge.
- [library-state] Added normalized per-game `game.addons` persistence, rescan/merge preservation, uninstall pruning across active and archived libraries, and FIFO/LIFO `PlaytimeSessionManager` launch/termination hooks.
- [ui] Added unified 4-tab `AddonsManagerModal` (`Marketplace`, `<Game Name>`, `All Installed Add-ons`, `<Addon Name>` Detail/Settings with `Raw JSON` sync and `Request Add-on for a Tool` / `Sent Requests`) plus compact 3-tier `GameCard` `Pinned Add-ons` submenu across all 5 locales.
