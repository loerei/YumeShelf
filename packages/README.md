# Headless Packages

All Electron-free domain logic lives under `packages/`. Modules in `src/main/` consume these packages through thin Electron host adapters (IPC controllers, `utilityProcess` bootstraps, `userData` paths, secret stores).

| Package | Path | Scope | Subpaths / Notes |
| :--- | :--- | :--- | :--- |
| `@yumeshelf/engine` | `packages/yume-engine/` | Game engine inspection (binary headers, import tables, engine rules), save folder resolution (deterministic paths, Wine/Proton prefixes, heuristic scans), and save codecs (decoding, encoding, crypto, schema extraction, delta updates). | Root export only; zero Electron dependency. See [yume-engine/README.md](yume-engine/README.md). |
| `@yumeshelf/translator` | `packages/yume-translator/` | Translation pipelines, online/BYOK providers, offline NMT core logic (model manifests, route planning, download/integrity managers, worker host state machines, WASM loaders, language detection). | Heavy Node-only offline adapters are isolated behind dedicated subpaths (e.g. `@yumeshelf/translator/bergamot`). |
