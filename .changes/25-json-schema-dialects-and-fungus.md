---
bump: minor
---
- [save-codecs] Added an extensible `JsonSchemaDialect` pipeline (`JSON_SCHEMA_DIALECTS`, `resolveJsonSchemaDialect`, `GenericJsonDialect`) and `options.dialects` dependency injection across JSON-bearing save strategies (`pure-json`, `keyed-json`, `unity-aes-json`, `unity-binary-formatter`, and `generic`), along with custom tab display labels (`setTabLabel`).
- [save-codecs] Added `FungusTypedVariablesDialect` to project Unity Fungus typed-variable tables into per-flowchart Save Editor tabs with active-slot projection, bijective IPC-safe key/tab codecs (`toFungusFlowchartTabId`, `encodeFungusVariableKey`, `decodeFungusVariableKey`), and linear batch `applyDeltas` write-back.
- [save-codecs] Projected non-finite JS numeric scalars (`Infinity`, `-Infinity`, `NaN`) as read-only string fields and blocked write-back mutations across JSON save dialects.
