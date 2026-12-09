# 01 - Rust Dual-Arch `SetWindowsHookEx` Companion & Manifest

## Epic
PRD: Native Win32 Background Hook Add-on in Rust (Epic 20)

## Status
planned

## Blocked by
None - can start after `04.1-addon-core-package` + `04.2-addon-host-and-ui` lands and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Dual-Arch Rust Launcher & Hook DLL (`x86` + `x64`)**:
  - **Target Area / Seam:** Standalone repo `yumeshelf/addon-background-win32` (TBD post-!REC)
  - Inspect target PID architecture (`IsWow64Process2`), dispatch matching 32-bit or 64-bit hook helper, install `SetWindowsHookEx` (`WH_CALLWNDPROC`) on the game window thread(s), suppress focus-loss transitions cleanly, and unhook on companion exit without writing logs into `gameDir`.
- [ ] 2. **Add-on Manifest & Registry Metadata**:
  - **Target Area / Seam:** `manifest.json` in `yumeshelf/addon-background-win32` & `yumeshelf/addon-registry` (TBD post-!REC)
  - Declare `strategy: 'companion'`, Windows platform constraint, compatible engine rules (Unity, Wolf RPG, Ren'Py, generic Win32), and SHA-256 verification metadata.

## Acceptance Criteria
- [ ] Both `x86_64-pc-windows-msvc` and `i686-pc-windows-msvc` targets build cleanly via Cargo with zero C++ toolchain dependencies.
- [ ] Hook attaches to matching architecture, unhooks cleanly on exit, and writes zero files into the game directory.
- [ ] Execute automated verification command: `cargo test` in `yumeshelf/addon-background-win32` (exact commands finalized post-!REC).

## Verification Command
```bash
cargo test
```
