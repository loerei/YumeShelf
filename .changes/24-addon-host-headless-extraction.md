---
bump: patch
---

Extract headless add-on persistence and orchestration (`SentRequestsStore`, `AddonDocFetcher`, `AddonCatalogCoordinator`, `AddonSessionCoordinator`, and shared path/key validation helpers) from `src/main/addons/` into `@yumeshelf/addons` (`packages/yume-addons`), reducing `src/main/addons/addon-host-service.ts` to a thin Electron host adapter.
