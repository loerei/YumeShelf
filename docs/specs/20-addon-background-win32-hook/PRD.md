# PRD: Native Win32 Background Hook Add-on in Rust (Epic 20)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `36f793bd32c100f1b2515cd545cee1e7fbcb65b5`
- **Upstream Prerequisite:** `04.1-addon-core-package`, `04.2-addon-host-and-ui`, `04.3-addon-task-runner-and-vault`, `19-addon-background-chromium-and-cleanup`

## Problem Statement

Win32, Unity, DirectX, Wolf RPG, Ren'Py, and older RPG Maker (`xp`/`vx`/`vx-ace`/`2000`/`2003`) games often pause gameplay or rendering when unfocused by handling window focus messages (`WM_KILLFOCUS`, `WM_ACTIVATE`, `WM_ACTIVATEAPP`) or querying `GetForegroundWindow()` / `GetActiveWindow()`. These engines do not respond to Chromium launch flags (`background-chromium`), yet bundling a Windows hook binary inside the core YumeShelf installer risks Windows Defender false-positive quarantine.

Additionally, `AddonHostService.handleBeforeLaunch` (`src/main/addons/addon-host-service.ts`) currently spawns `strategy: 'companion'` processes before the game PID exists with `env: { ...context.launchParams.env, ...plan.launchEnv, ...companionCredEnv }`:
1. It omits `...process.env`, stripping `SystemRoot`, `PATH`, and `TEMP` on Windows when `child_process.spawn` receives a custom `env` object.
2. It does not inject target game context (`YUMESHELF_GAME_EXE`, `YUMESHELF_GAME_DIR`, `YUMESHELF_GAME_KEY`, `YUMESHELF_HOST_PID`), leaving companion executables unable to identify which newly spawned game process to attach to or detect host termination.

## Solution

1. **Minimal Host Companion Env Contract Fix (`YumeShelf`):** Update `AddonHostService.handleBeforeLaunch` in `src/main/addons/addon-host-service.ts` to inherit `...process.env` and inject `YUMESHELF_GAME_EXE`, `YUMESHELF_GAME_DIR`, `YUMESHELF_GAME_KEY`, and `YUMESHELF_HOST_PID` into companion launch environments, preserving all existing shim, launch-args, and credential vault behavior.
2. **Standalone Rust Repository (`yumeshelf/addon-background-win32`):** Build a dedicated, opt-in Windows companion add-on distributed exclusively via its own GitHub Releases and indexed in `yumeshelf/addon-registry`, keeping the core YumeShelf installer free of hook binaries.
3. **Dual-Arch Rust Hook (`x86` + `x64`, `SetWindowsHookExW` + `SetWindowSubclass`):**
   - Launcher binary (`background-win32-launcher.exe`, x64) accepts both `--exe <path>` / `YUMESHELF_GAME_EXE` (waits for the newly spawned process matching the normalized executable path using a monotonic `std::time::Instant` deadline bounded by `--timeout-ms <u64>`, default `60000`, and a bounded poll interval `PROCESS_POLL_INTERVAL_MS = 100`) and `--pid <pid>` (direct attach mode for CI harness and manual testing).
   - Inspects target process architecture via `IsWow64Process2`, loads `background-win32-hook-x64.dll` directly for 64-bit targets or delegates to `background-win32-helper-x86.exe` + `background-win32-hook-x86.dll` for 32-bit WOW64 targets. Both `launcher` and `helper-x86` resolve their co-located hook DLL exclusively relative to `std::env::current_exe()?.parent()` and load it via `LoadLibraryExW(..., LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32)` (with null-check and `FreeLibrary` RAII guard), never by bare filename, CWD, or `PATH`.
   - Uses a two-stage Win32 hook seam without writing any files into `gameDir`:
     - **Stage 1 (Thread-Scoped Injection via `SetWindowsHookExW(WH_CALLWNDPROC)`):** After resolving `target_pid`, polls within the remaining monotonic `--timeout-ms` budget via `EnumWindows` + `GetWindowThreadProcessId` (`tid != 0 && pid == target_pid`) until at least one target GUI thread is discovered, then installs a strictly **thread-scoped** `SetWindowsHookExW(WH_CALLWNDPROC, proc, hmodule, thread_id)` (global hooks with `dwThreadId == 0` are explicitly prohibited). Uses `WH_CALLWNDPROC` solely as the documented thread-context injection mechanism (avoiding `CreateRemoteThread(LoadLibrary)`). Inside `CallWndProc` (on the target GUI thread), installs a window subclass via `SetWindowSubclass` (`comctl32`) on target top-level/child HWNDs, tracking subclassed HWNDs in per-thread/thread-tagged DLL state and guarding against duplicate installation.
     - **Stage 2 (Suppression in `SUBCLASSPROC` & Pure Predicate):** Extracts a pure helper `should_suppress_message(msg: u32, wparam: usize) -> bool` in `crates/hook-dll/src/lib.rs` (invoked by `SUBCLASSPROC`) returning `true` for `WM_KILLFOCUS`, `WM_ACTIVATE` when `(wparam & 0xFFFF) == WA_INACTIVE`, and `WM_ACTIVATEAPP` when `wparam == 0`, and `false` otherwise. `SUBCLASSPROC` returns `0` without calling `DefSubclassProc` when `should_suppress_message` is `true`, forwards all other messages to `DefSubclassProc`, and on `WM_NCDESTROY` calls `RemoveWindowSubclass` and evicts the destroyed `HWND` from the DLL's tracked subclass set.
   - Monitors both target process exit and `YUMESHELF_HOST_PID` exit, executing a synchronized unsubclass teardown before calling `UnhookWindowsHookEx`.
4. **Automated Dummy Win32 Test Harness & Release Pipeline:** Ship a lightweight dummy Win32 GUI test binary (`x86_64` and `i686`) in CI (`windows-latest`) that logs `WM_KILLFOCUS` / `WM_ACTIVATE` / `WM_ACTIVATEAPP` transitions over stdout, verifying both `--pid` and `--exe` attach modes, focus-loss suppression, and clean teardown before packaging a single universal Windows release `.zip` + SHA-256 checksum for `yumeshelf/addon-registry`.

## User Stories

1. As a Windows player running Unity, Wolf RPG, Ren'Py, or classic Win32 games, I want an opt-in Marketplace add-on that keeps unfocused games running across both 32-bit and 64-bit executables.
2. As a maintainer, I want this native hook isolated in its own repository and release artifacts so that any antivirus false positive never impacts the core YumeShelf installer.

## Implementation Decisions

- **Host Companion Env Contract (`src/main/addons/addon-host-service.ts`):**
  ```ts
  const RESERVED_COMPANION_HOST_ENV_KEYS = new Set([
    'YUMESHELF_GAME_EXE',
    'YUMESHELF_GAME_DIR',
    'YUMESHELF_GAME_KEY',
    'YUMESHELF_HOST_PID',
  ]);

  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...context.launchParams.env,
    ...plan.launchEnv,
    ...companionCredEnv,
  };
  for (const key of Object.keys(mergedEnv)) {
    if (RESERVED_COMPANION_HOST_ENV_KEYS.has(key.toUpperCase())) {
      delete mergedEnv[key];
    }
  }
  const companionEnv: NodeJS.ProcessEnv = {
    ...mergedEnv,
    YUMESHELF_GAME_EXE: context.exePath,
    YUMESHELF_GAME_DIR: gameDir,
    YUMESHELF_GAME_KEY: context.gameKey,
    YUMESHELF_HOST_PID: String(process.pid),
  };
  ```
  Any case-insensitive collision with `RESERVED_COMPANION_HOST_ENV_KEYS` is stripped from `mergedEnv` before assigning the canonical uppercase `YUMESHELF_GAME_*` and `YUMESHELF_HOST_PID` values so add-on manifests or custom env entries cannot spoof or shadow host metadata on case-insensitive Windows environments.
- **Rust Toolchain & Dual-Arch Packaging:** Written in Rust using `windows-sys` / `windows` crates (zero MinGW/C++ dependency), compiled for `x86_64-pc-windows-msvc` (`background-win32-launcher.exe`, `background-win32-hook-x64.dll`) and `i686-pc-windows-msvc` (`background-win32-helper-x86.exe`, `background-win32-hook-x86.dll`), packaged into a single Windows release `.zip` with `manifest.json`.
- **Add-on Manifest Contract (`@yumeshelf/addons` `manifestVersion: 1`):**
  ```json
  {
    "manifestVersion": 1,
    "id": "background-win32",
    "name": "Background Runner (Win32 Hook)",
    "version": "1.0.0",
    "author": "YumeShelf",
    "description": "Keeps unfocused Windows games (Unity, Wolf RPG, Ren'Py, DirectX, classic RPG Maker) running using a dual-arch Win32 hook.",
    "category": "utility",
    "engineCompatibility": [
      "Unity",
      "Wolf RPG",
      "Ren'Py",
      "Unreal Engine",
      "Godot",
      "Flash",
      "Others",
      { "tag": "RPGM", "variants": ["xp", "vx", "vx-ace", "2000", "2003"] }
    ],
    "strategy": "companion",
    "variants": [
      {
        "id": "win32-universal",
        "os": ["win32"],
        "arch": ["x64", "x86"],
        "downloadUrl": "https://github.com/yumeshelf/addon-background-win32/releases/download/v1.0.0/background-win32-v1.0.0-win32.zip",
        "sha256": "<64-hex-sha256>",
        "entryPoint": "background-win32-launcher.exe"
      }
    ],
    "readmeUrl": "https://raw.githubusercontent.com/yumeshelf/addon-background-win32/main/README.md"
  }
  ```
- **Opt-In Distribution Only:** `background-win32` is strictly manual opt-in from the Marketplace. It is never bundled in the YumeShelf installer, never pre-installed for new users, and never auto-installed during legacy migrations.
- **Clean Exit, Synchronized Teardown & Watchdog:**
  - Because Node.js `child.kill('SIGTERM')` on Windows terminates processes abruptly (`TerminateProcess`), the launcher watches both the target game process handle (or `helper-x86` child process handle when delegating) and `YUMESHELF_HOST_PID` (`WaitForMultipleObjects`), tearing down cleanly as soon as either exits. Whenever `--host-pid` / `YUMESHELF_HOST_PID` is provided, if `OpenProcess(SYNCHRONIZE, FALSE, host_pid)` returns `NULL` (e.g., host already exited before companion startup), `launcher` and `helper-x86` MUST fail closed and terminate cleanly (`0`) immediately rather than running without a host watchdog.
  - **Synchronized Unsubclass Teardown & Re-Subclass Guard:** Define a registered window message `RegisterWindowMessageW("YumeShelf.BackgroundWin32.Unsubclass")` and a per-process `TEARDOWN_ACTIVE: AtomicBool` in `crates/hook-dll/src/lib.rs`. When `CallWndProc` or `SUBCLASSPROC` observes `YumeShelf.BackgroundWin32.Unsubclass`, it sets `TEARDOWN_ACTIVE.store(true, Ordering::Release)`, drains **all** tracked subclassed HWNDs belonging to the current UI thread (`GetWindowThreadProcessId(hwnd, null) == GetCurrentThreadId()`) into a local `Vec<HWND>`, releases any `Mutex` guard / `RefCell` borrow *before* calling Win32 APIs (preventing dangling child subclasses and same-thread re-entrancy deadlocks), and calls `RemoveWindowSubclass` on every drained HWND. `CallWndProc` MUST short-circuit (never calling `SetWindowSubclass`) whenever `TEARDOWN_ACTIVE.load(Ordering::Acquire)` is `true` or the message is `WM_NCDESTROY` / `YumeShelf.BackgroundWin32.Unsubclass`. Before calling `UnhookWindowsHookEx`, the launcher (x64) / helper (x86) MUST enumerate both top-level windows (`EnumWindows` filtered by `target_pid`) and child windows (`EnumChildWindows`), record `(tid, hwnd)` via `GetWindowThreadProcessId`, deduplicate by `tid`, and send `YumeShelf.BackgroundWin32.Unsubclass` once per unique UI thread via `SendMessageTimeoutW` with `SMTO_NORMAL | SMTO_ABORTIFHUNG` and a bounded timeout (`2000ms`) so every target UI thread invokes `RemoveWindowSubclass` while the hook DLL is still mapped; only after unsubclassing completes may it call `UnhookWindowsHookEx`.
  - **`launcher` (x64) -> `helper-x86` (x86) Graceful Shutdown Seam:** `background-win32-launcher.exe` resolves `background-win32-helper-x86.exe` relative to `std::env::current_exe()?.parent()` (never via `PATH`/CWD or `cmd.exe /c`), creates a per-launch manual-reset Win32 Event with a `Local\`-scoped CSPRNG-suffixed name (e.g., `Local\YumeShelf.BgWin32.Shutdown.<launcher_pid>.<target_pid>.<csprng_hex>`), and spawns `helper-x86.exe` via `std::process::Command::new(&helper_path)` with direct argument arrays (`--pid <target_pid>`, `--host-pid <launcher_pid>`, `--shutdown-event <name>`) and `CREATE_NO_WINDOW` (`0x08000000`) via `CommandExt::creation_flags`. `background-win32-helper-x86.exe` opens the shutdown event (`OpenEventW`) and waits natively on `[target_handle, host_handle, shutdown_event_handle]` in a single `WaitForMultipleObjects` call; on any trigger, it executes the synchronized unsubclass teardown (`SendMessageTimeoutW` with `SMTO_NORMAL | SMTO_ABORTIFHUNG` + `UnhookWindowsHookEx`) before exiting `0`. When `launcher` needs to stop `helper-x86.exe` (e.g. on `YUMESHELF_HOST_PID` exit), it signals the shutdown event (`SetEvent`) and waits with a bounded timeout before escalating to `TerminateProcess`.
- **PR Base Branch (`YumeShelf` host patch):** MUST target `epic/addons-platform` (never `main`).

## Intentional Deltas

> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**: `AddonHostService.handleBeforeLaunch` in `src/main/addons/addon-host-service.ts` merges `...process.env` and appends `YUMESHELF_GAME_EXE`, `YUMESHELF_GAME_DIR`, `YUMESHELF_GAME_KEY`, and `YUMESHELF_HOST_PID` into the `env` passed to `CompanionSupervisor.launch`.

## Testing Decisions

- **Host Companion Env Seam (`YumeShelf`):** Unit test in `src/main/addons/addon-host-service.test.ts` verifying `CompanionSupervisor.launch` receives inherited `process.env` plus `YUMESHELF_GAME_EXE`, `YUMESHELF_GAME_DIR`, `YUMESHELF_GAME_KEY`, and `YUMESHELF_HOST_PID`, and that manifest `launchEnv` or `context.launchParams.env` cannot override or case-insensitively shadow `YUMESHELF_GAME_*` / `YUMESHELF_HOST_PID`.
- **Automated Windows CI Integration Harness (`yumeshelf/addon-background-win32`):** Dummy Win32 window app built for both `x86_64-pc-windows-msvc` and `i686-pc-windows-msvc` on `windows-latest`, verifying `--pid` and `--exe` attach modes, focus-loss suppression, zero files written to target dir, and clean unhooking on exit.
- **Manifest Validation Seam:** Validate `manifest.json` / `registry.json` entry against `@yumeshelf/addons` `parseAddonManifest`.
- **Manual Verification:** User verifies representative real games (Unity, Wolf RPG, classic 32-bit VN) for audio/input side effects after installing from Marketplace.

## Out of Scope

- Bundling hook binaries inside the main YumeShelf installer or `.asar`.
- Auto-installing `background-win32` during migrations or pre-installing for new users.
- Linux/macOS native window hooking (Windows-only add-on).

## Tickets

- `01.1` - Host Companion Env Contract (`tickets/01.1-host-companion-env-contract.md`)
- `01.2` - Rust Dual-Arch `SetWindowsHookExW` + `SetWindowSubclass` Companion (`tickets/01.2-rust-win32-hook-companion.md`)
- `02` - Automated Dummy Win32 CI Harness & Release Pipeline (`tickets/02-win32-dummy-harness-and-release.md`)
