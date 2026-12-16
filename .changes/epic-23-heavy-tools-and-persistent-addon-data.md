---
bump: minor
---

- Add persistent per-add-on data directory (`addon-data/<addonId>/`) preserved across upgrades, injected via `YUMESHELF_ADDON_DATA_DIR` and `{{addonDataDir}}`, with opt-in data cleanup on uninstall.
- Add ZIP64 archive extraction support, configurable local archive size caps, and upfront disk-space pre-checks (`DISK_SPACE_INSUFFICIENT`) via `statfs`.
- Add opt-in `externalExecutable` binding for `companion` and `task` add-ons with native OS file picker IPC, upgrade preservation, direct/wrapper execution modes, and Add-on Detail View controls.
