# 02 - Automated Dummy Win32 CI Harness & Release Pipeline

## Epic
PRD: Native Win32 Background Hook Add-on in Rust (Epic 20)

## Status
done

## Blocked by
- `01.1` - Host Companion Env Contract
- `01.2` - Rust Dual-Arch `SetWindowsHookExW` + `SetWindowSubclass` Companion

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Dummy Win32 GUI Test Harness (`x86` & `x64`)**:
  - **Files:** **[MODIFY]** `Cargo.toml`, **[NEW]** `crates/dummy-win32-app/src/main.rs`, `crates/launcher/tests/integration_hook.rs` in `yumeshelf/addon-background-win32`
  - Register `crates/dummy-win32-app` in workspace `members` in `Cargo.toml`.
  - Create a minimal Win32 GUI binary compiled for both `x86_64-pc-windows-msvc` and `i686-pc-windows-msvc` that opens a top-level window containing at least one child HWND (e.g., a child `STATIC`/`BUTTON` control), prints both the top-level HWND and child HWND alongside its PID, and logs observed `WM_KILLFOCUS` / `WM_ACTIVATE` / `WM_ACTIVATEAPP` transitions over stdout.
  - Integration tests (`crates/launcher/tests/integration_hook.rs`) stage all 4 built binaries into a single temp directory with their packaged names (`background-win32-launcher.exe`, `background-win32-hook-x64.dll`, `background-win32-helper-x86.exe`, `background-win32-hook-x86.dll`), spawn `background-win32-launcher.exe` from a working directory distinct from the staged addon directory (e.g., `%TEMP%`) to empirically confirm CWD-independent DLL loading (capturing or inheriting `launcher` `stderr` and including it in timeout/exit-status assertion messages), spawn the dummy app (both 64-bit and 32-bit), attach via both `--pid` and `YUMESHELF_GAME_EXE` (`--exe`), shift focus to a second window, assert focus-loss transitions are suppressed while hooked, assert zero files are created in the dummy app directory, and verify clean unhooking and exit when the dummy app terminates.
  - Verify live-target host-exit teardown for both 64-bit (`x86_64`) and 32-bit (`i686`) dummy windows: dispatch a benign message (e.g., `WM_NULL`) to the child HWND *while the hook is active* (forcing `CallWndProc` to lazily subclass the child HWND), then terminate a simulated `YUMESHELF_HOST_PID` process while the dummy Win32 window remains open, await `launcher` exit status (`0`) within a bounded timeout (no fixed `thread::sleep`), send a post-teardown verification message to the child HWND and read dummy-app stdout lines with bounded timeouts to assert both top-level and child HWNDs remain responsive without crashing (no Access Violation) and resume receiving `WM_KILLFOCUS` / `WM_ACTIVATE` / `WM_ACTIVATEAPP`, and wrap all spawned child processes (dummy app, focus-stealer, simulated host, launcher) in an RAII `Drop` guard that terminates and reaps handles even on assertion failure.
- [x] 2. **GitHub Actions Build, Checksum & Release Workflow**:
  - **Files:** **[NEW]** `.github/workflows/ci-release.yml` in `yumeshelf/addon-background-win32`; **[MODIFY]** `registry.json` in `yumeshelf/addon-registry`
  - Build `x86_64-pc-windows-msvc` and `i686-pc-windows-msvc` binaries on `windows-latest` (explicitly installing `rustup target add i686-pc-windows-msvc`), run unit + dummy Win32 integration tests for both architectures, package `background-win32-<tag>-win32.zip` (`manifest.json`, `background-win32-launcher.exe`, `background-win32-hook-x64.dll`, `background-win32-helper-x86.exe`, `background-win32-hook-x86.dll`), emit `SHA256SUMS.txt`, and publish GitHub Release on `v*` tags.
  - Publish the verified release `downloadUrl` and `sha256` entry for `background-win32` into `yumeshelf/addon-registry/registry.json` and confirm live raw URL + Marketplace schema validation via `@yumeshelf/addons` `parseAddonManifest`.

## Acceptance Criteria
- [x] Automated CI test passes for both x86 and x64 dummy Win32 windows on `windows-latest` covering CWD-independent DLL loading (invoked from a directory distinct from the staged addon dir), `--pid`, `--exe`/`YUMESHELF_GAME_EXE`, focus-loss suppression, zero directory pollution, target-exit teardown, and live-target host-exit teardown (both top-level and child HWNDs remain responsive to post-teardown messages without crashing and resume focus-loss events with zero orphan processes).
- [x] Release workflow produces a verified `.zip` + SHA-256 consumable by YumeShelf Marketplace without modifying the main YumeShelf installer.
- [x] `yumeshelf/addon-registry/registry.json` contains the verified `background-win32` entry matching the published release asset SHA-256 and passing `@yumeshelf/addons` `parseAddonManifest`.
- [x] Execute automated verification commands below on `windows-latest` (after building both `x86_64-pc-windows-msvc` and `i686-pc-windows-msvc` targets) plus `parseAddonManifest` validation against `registry.json`.

## Verification Command
```bash
cargo build --release --target x86_64-pc-windows-msvc
cargo build --release --target i686-pc-windows-msvc -p background-win32-hook -p background-win32-helper-x86 -p dummy-win32-app
cargo test -p background-win32-launcher --test integration_hook
# From YumeShelf repo root (after npm run build:addons):
node -e "const fs = require('node:fs'); const { parseAddonManifest } = require('./packages/yume-addons/dist/index.cjs'); const reg = JSON.parse(fs.readFileSync('<path-to-addon-registry>/registry.json', 'utf8')); const entry = reg.addons.find((a) => a.id === 'background-win32'); if (!entry) throw new Error('missing background-win32'); parseAddonManifest(entry); console.log('registry.json entry valid');"
```
