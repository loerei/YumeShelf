---
bump: minor
---
- [addons] Added `runtime: 'node'` task execution support backed by Electron's embedded Node runtime (`ELECTRON_RUN_AS_NODE=1`) with environment scrubbing and hardened failure logging for cross-platform `strategy: 'task'` add-ons.
- [addons] Added `configSchema` default value resolution and optional flag pruning in task argument interpolation (`interpolateTaskArgs` / `AddonSessionCoordinator`) along with strict `configSchema` ingress validation.
