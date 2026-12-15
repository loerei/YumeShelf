---
bump: minor
---

Extract headless playtime tracking and session orchestration into `@yumeshelf/playtime` (`packages/yume-playtime`), relocate the Rust `playtime-helper` crate under `packages/yume-playtime/native/`, and convert `src/main/playtime-session-manager.ts` and `src/main/playtime-helper-paths.ts` into thin Electron host adapters.
