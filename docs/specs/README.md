# YumeShelf Specifications & Architecture Roadmap

This directory contains the authoritative Product Requirements Documents (PRDs) and modular implementation tickets for YumeShelf epics.

---

## Authoritative Epic Execution Roadmap

```mermaid
flowchart TD
    DONE["Epics 01, 02, 06, 07, 08, 09.1, 09.2, 10, 11, 12-18<br/><b>STATUS: IMPLEMENTED</b>"]
    --> E041["Epic 04.1: Headless Add-on Core Package<br/><b>STATUS: NEXT (CONCRETE DRAFT)</b><br/>(@yumeshelf/addons, Registry, SSRF/ZIP Installer, Shim/Companion Engine)"]
    E041 --> E042["Epic 04.2: Electron Add-on Host & Unified UI<br/><b>STATUS: HORIZON</b><br/>(game.addons, Session Hooks, IPC, AddonsManagerModal, 3-Tier Menu)"]
    E042 --> E043["Epic 04.3: Task Runner & Credential Vault<br/><b>STATUS: HORIZON</b>"]
    E042 --> E19["Epic 19: Chromium Background Add-on & C++ Cleanup<br/><b>STATUS: HORIZON</b>"]
    E042 --> E20["Epic 20: Rust Win32 Background Hook Add-on<br/><b>STATUS: HORIZON</b>"]
    E042 --> E21["Epic 21: playtime-helper Package Extraction<br/><b>STATUS: HORIZON</b>"]
    E042 --> E22["Epic 22: XUnity.AutoTranslator Add-on Migration<br/><b>STATUS: HORIZON</b>"]
    E042 --> E03["Epic 03: Virtual Nested Folders & Workspaces<br/><b>STATUS: SCHEDULED</b>"]
    E03 --> E05["Epic 05: macOS Implementation<br/><b>STATUS: SCHEDULED</b>"]

    classDef implemented fill:#1e3a1e,stroke:#4caf50,color:#fff;
    classDef next fill:#3d2f00,stroke:#ffb74d,color:#fff;
    classDef scheduled fill:#2c2c2c,stroke:#888,color:#ddd;

    class DONE implemented;
    class E041 next;
    class E042,E043,E19,E20,E21,E22,E03,E05 scheduled;
```

---

## Epic Details & Status Overview

| Sequence | Epic | Directory | Status | Core Responsibility |
| :---: | :--- | :--- | :---: | :--- |
| **01-18** | **Core, MultiOS, React 19, Folder Sort, Mascot, Save Codecs, Durability & Translation** | `01-*`, `02-*`, `06-*`..`18-*` | **Implemented** | Headless `@yumeshelf/engine` & `@yumeshelf/translator`, MultiOS seams, React 19 UI, Folder DnD/FLIP, Mascot Hide-and-Seek, ES3/GVAS/SOL/RGSS/Utage codecs, metadata durability (`schemaVersion: 3`), BYOK & Bergamot offline NMT. |
| **04.1** | **Headless Add-on Core & Runtime Engine** | [`04.1-addon-core-package/`](04.1-addon-core-package/) | **Next (CONCRETE)** | `@yumeshelf/addons` headless package, `evaluateEngineCompatibility`, `yumeshelf/addon-registry` client + offline cache, `installed.json`, SSRF/Zip-Slip installer, `AddonLifecycleEngine` (shim collision guard + crash recovery) & `CompanionSupervisor`. |
| **04.2** | **Electron Add-on Host Integration, Persistence & Unified UI** | [`04.2-addon-host-and-ui/`](04.2-addon-host-and-ui/) | **HORIZON** | `game.addons` persistence + uninstall pruning, `PlaytimeSessionManager` FIFO/LIFO hooks, thin `AddonHostService` + guarded `autoUpdate` + IPC, unified 4-tab `AddonsManagerModal` (Windhawk/VS Code declarative Settings) & 3-tier `Pinned Add-ons` menu. |
| **04.3** | **Add-on Task Runner, Floating Drawer & Credential Vault** | [`04.3-addon-task-runner-and-vault/`](04.3-addon-task-runner-and-vault/) | **HORIZON** | FIFO `strategy: 'task'` queue engine, Floating Task Drawer UI, generalized `safeStorage` Credential Vault with env-only secret injection. |
| **19** | **Chromium/NW.js Background Add-on & C++ Cleanup** | [`19-addon-background-chromium-and-cleanup/`](19-addon-background-chromium-and-cleanup/) | **HORIZON** | Standalone `yumeshelf/addon-background-chromium` (`strategy: 'launch-args'`), `runInBackground` migration, and deletion of legacy `native/background-injector/` C++ files. |
| **20** | **Native Win32 Background Hook Add-on (Rust)** | [`20-addon-background-win32-hook/`](20-addon-background-win32-hook/) | **HORIZON** | Standalone Rust repo `yumeshelf/addon-background-win32` (`strategy: 'companion'`, x86+x64 `SetWindowsHookEx`, outside main installer) + automated dummy Win32 CI harness. |
| **21** | **`playtime-helper` Workspace Package Extraction** | [`21-playtime-helper-package-extraction/`](21-playtime-helper-package-extraction/) | **HORIZON** | Extract Rust `playtime-helper` + headless TS journal/supervision orchestration into monorepo `packages/yume-playtime/` (`@yumeshelf/playtime`). |
| **22** | **XUnity.AutoTranslator Add-on Migration** | [`22-addon-xunity-autotranslator-migration/`](22-addon-xunity-autotranslator-migration/) | **HORIZON** | Standalone `yumeshelf/addon-xunity-autotranslator` (`strategy: 'shim'`), `game.autoTranslate -> game.addons` migration, and decommissioning of `src/main/translation/translation-service.ts`. |
| **03** | **Virtual Nested Folders & Dual Workspaces** | [`03-virtual-nested-folders-and-workspaces/`](03-virtual-nested-folders-and-workspaces/) | **Scheduled** | Virtual folder hierarchies, Favorite Desk vs. Library dual workspace modes (reconcile against React 19 / `schemaVersion: 3` before start). |
| **05** | **macOS Implementation** | [`05-macos-implementation/`](05-macos-implementation/) | **Scheduled** | Native macOS runtime capabilities, DMG auto-updater strategy, and Wine/Whisky wrappers. |
