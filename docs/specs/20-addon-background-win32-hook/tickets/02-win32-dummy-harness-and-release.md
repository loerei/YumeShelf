# 02 - Automated Dummy Win32 CI Harness & Release Pipeline

## Epic
PRD: Native Win32 Background Hook Add-on in Rust (Epic 20)

## Status
planned

## Blocked by
- `01` - Rust Dual-Arch `SetWindowsHookEx` Companion & Manifest

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Dummy Win32 GUI Test Harness (`x86` & `x64`)**:
  - **Target Area / Seam:** `tests/` harness in `yumeshelf/addon-background-win32` (TBD post-!REC)
  - Create a minimal Win32 GUI test binary reporting `WM_KILLFOCUS` / `WM_ACTIVATE` / `WM_ACTIVATEAPP` events over stdout; spawn it, attach the companion hook, shift focus away, and assert the dummy window remains active and exits cleanly when unhooked.
- [ ] 2. **GitHub Actions Build, Checksum & Release Workflow**:
  - **Target Area / Seam:** `.github/workflows/` in `yumeshelf/addon-background-win32` (TBD post-!REC)
  - Build x86 + x64 binaries on `windows-latest`, run the dummy Win32 integration suite, package release `.zip` with `manifest.json`, and emit SHA-256 checksums for `yumeshelf/addon-registry`.

## Acceptance Criteria
- [ ] Automated CI test passes for both x86 and x64 dummy Win32 windows on `windows-latest`.
- [ ] Release workflow produces a verified `.zip` + SHA-256 consumable by YumeShelf Marketplace without modifying the main YumeShelf installer.
- [ ] Execute automated verification command: `cargo test --tests` on `windows-latest` (exact commands finalized post-!REC).

## Verification Command
```bash
cargo test --tests
```
