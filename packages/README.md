# Headless Packages

All Electron-free domain logic lives under `packages/`. Modules in `src/main/` consume these packages through thin Electron host adapters (IPC controllers, `utilityProcess` bootstraps, `userData` paths, secret stores).

| Package | Path | Scope | Subpaths / Notes |
| :--- | :--- | :--- | :--- |
| `@yumeshelf/engine` | `packages/yume-engine/` | Game engine inspection (binary headers, import tables, engine rules), save folder resolution (deterministic paths, Wine/Proton prefixes, heuristic scans), and save codecs (decoding, encoding, crypto, schema extraction, delta updates). | Root export only; zero Electron dependency. See [yume-engine/README.md](yume-engine/README.md). |
| `@yumeshelf/translator` | `packages/yume-translator/` | Translation pipelines, online/BYOK providers, offline NMT core logic (model manifests, route planning, download/integrity managers, worker host state machines, WASM loaders, language detection). | Heavy Node-only offline adapters are isolated behind dedicated subpaths (e.g. `@yumeshelf/translator/bergamot`). |
| `@yumeshelf/addons` | `packages/yume-addons/` | Headless add-on core: manifest schema & ingress parser, writable VFS seam (`IAddonFileSystem`), programmatic error taxonomy, SSRF/ZIP security, registry/installer, shim lifecycle & collision guard, and companion supervisor. | Root export only; zero Electron dependency, zero third-party runtime dependencies beyond `@yumeshelf/engine`. |
| `@yumeshelf/playtime` | `packages/yume-playtime/` | Headless playtime supervision: session journal schema & atomic I/O, helper path resolution, detached helper process spawning, session recovery/quarantine, and lifecycle hook orchestration. | Root export only; zero Electron dependency, zero third-party runtime dependencies. |
