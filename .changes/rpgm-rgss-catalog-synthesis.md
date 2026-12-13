---
bump: minor
---

- Synthesize named unowned/unset catalog entries (`items`, `weapons`, `armors`, `variables`, `switches`) from RPG Maker XP/VX/VX Ace (`Data/*.rxdata|rvdata|rvdata2`) metadata in standard RGSS saves without polluting generic saves.
- Truncate RGSS inventory quantities to integers and delete keys from `RubyHash` when updated to `<= 0` to match `Game_Party#gain_item` semantics.
