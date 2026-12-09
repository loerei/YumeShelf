# PRD: Native Win32 Background Hook Add-on in Rust (Epic 20)

- **Change Mode:** `GREENFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `d5215e5`
- **Upstream Prerequisite:** `04.1-addon-core-package` + `04.2-addon-host-and-ui`

## Problem Statement

Win32, Unity, DirectX, Wolf RPG, and classic visual novel games often pause gameplay or rendering when unfocused by checking window focus messages (`WM_KILLFOCUS`, `WM_ACTIVATE`, `WM_ACTIVATEAPP`) or querying `GetForegroundWindow()` / `GetActiveWindow()`. These engines do not respond to Chromium launch flags, yet bundling a Windows hook binary inside the core YumeShelf installer risks Windows Defender false-positive quarantine.

## Solution

1. **Standalone Rust Repository (`yumeshelf/addon-background-win32`):** Build a dedicated, opt-in Windows companion add-on distributed exclusively via its own GitHub Releases and indexed in `yumeshelf/addon-registry`, keeping the core YumeShelf installer free of hook binaries.
2. **Dual-Arch Rust Hook (`x86` + `x64`, `SetWindowsHookEx`):** Detect target process architecture (`IsWow64Process2`), attach using Windows' documented `SetWindowsHookEx` (`WH_CALLWNDPROC`) instead of `CreateRemoteThread(LoadLibrary)`, handle focus/activation suppression and foreground queries safely across child windows without polluting the game directory with log files.
3. **Automated Dummy Win32 Test Harness:** Ship a lightweight dummy Win32 GUI test binary in CI (`windows-latest`) that tracks focus/activation state so x86 and x64 hook behavior is verified automatically before manual testing on real games.

## User Stories

1. As a Windows player running Unity, Wolf RPG, or classic Win32 games, I want an opt-in Marketplace add-on that keeps unfocused games running across both 32-bit and 64-bit executables.
2. As a maintainer, I want this native hook isolated in its own repository and release artifacts so that any antivirus false positive never impacts the core YumeShelf installer.

## Implementation Decisions

- Written in Rust (single native toolchain, zero MinGW/C++ dependency), compiled for `x86_64-pc-windows-msvc` and `i686-pc-windows-msvc`.
- Packaged as `strategy: 'companion'` with SHA-256 checksums published in `yumeshelf/addon-registry`.
- Companion exits cleanly when the target game process exits or when terminated by `CompanionSupervisor`.

## Upstream Assumptions

- `04.1-addon-core-package` + `04.2-addon-host-and-ui` provides `strategy: 'companion'`, `CompanionSupervisor`, SHA-256 verification, and `yumeshelf/addon-registry` installation.

## Testing Decisions

- Automated Windows CI integration test using a dummy Win32 window app (both x86 and x64) verifying focus-loss suppression and clean teardown.
- Manual user verification on representative real games (Unity, Wolf RPG, classic 32-bit VN) for audio/input side effects.

## Out of Scope

- Bundling hook binaries inside the main YumeShelf installer or `.asar`.
- Linux/macOS native window hooking (Windows-only add-on).

## Tickets

- `01` - Rust Dual-Arch `SetWindowsHookEx` Companion & Manifest (`tickets/01-rust-win32-hook-companion.md`)
- `02` - Automated Dummy Win32 CI Harness & Release Pipeline (`tickets/02-win32-dummy-harness-and-release.md`)
