# 01 — Enforce Fail-Fast Checksum & Table Ingress Validation in `WolfSavSaveCodec`

## Epic
PRD: Engine-Aware Save Strategy Dispatch, Wolf Fail-Fast Ingress, and Generalized Unity AES Key/IV Discovery

## Status
planned

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Add `WolfSavSaveCodec.sniff` and fail-fast checksum + variable-table ingress checks in `WolfSavSaveCodec.decode`**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/save-codecs/wolf-sav.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/wolf-sav.ts)
  - Extract a shared internal helper `inspectWolfSavBuffer(rawData: Buffer)` that:
    1. Rejects `!Buffer.isBuffer(rawData) || rawData.length < 20`.
    2. Decrypts `rawData.subarray(20)` via `WolfSavSaveCodec.crypt(payload, [header[0], header[3], header[9]])`.
    3. Computes `let sum = 0; for (let i = 0; i < decrypted.length; i += 1) sum = (sum + decrypted[i]) & 0xff;` and verifies `sum === header[2]`, returning immediately on checksum mismatch before allocating `decrypted.toString('latin1')` or running Step 4's variable-table scans.
    4. Only when Step 3 passes, scans `decrypted` for `sysVarOffset` (Tag 10 or flat variable array) and `matrixOffset` (`save/system.sav\0` + table count + marker `100`).
  - Implement `static sniff(rawData?: Buffer): boolean`: returns `true` iff steps 1–3 pass and `(sysVarOffset !== -1 || matrixOffset !== -1)` (never throws).
  - Update `static decode(rawData: Buffer)`:
    - Route directly through `inspectWolfSavBuffer(rawData)`'s `!Buffer.isBuffer(rawData) || rawData.length < 20` guard and throw `SaveCodecError('File too short to be a valid WOLF RPG save (minimum 20 bytes required)', 'PARSE_FAILED')` when `rawData` is not a `Buffer` or `rawData.length < 20`.
    - Throw `SaveCodecError('WOLF RPG .sav payload checksum mismatch', 'CHECKSUM_FAILED')` when `(sum & 0xff) !== header[2]`.
    - Throw `SaveCodecError('Unrecognized WOLF RPG .sav structure: no system or database variable table found', 'PARSE_FAILED')` when `sysVarOffset === -1 && matrixOffset === -1`.

- [x] 2. **Add headless `WolfSavSaveCodec` sniff and fail-fast ingress unit tests**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/tests/headless-save-codecs.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/headless-save-codecs.test.ts)
  - Verify `WolfSavSaveCodec.sniff` returns `true` for valid Tag-10, flat variable-array (non-Tag-10), and matrix Wolf `.sav` fixtures (and re-encoded buffers) and `false` for `undefined`, truncated buffers, checksum-corrupted buffers, all-zero buffers (`Buffer.alloc(64, 0)`), checksum-valid table-less buffers (`header[2] === 0x8c`), and Base64 ASCII payloads.
  - Verify `YumeEngine.decodeSaveFile('wolf-sav', ...)` throws `SaveCodecError` with `'CHECKSUM_FAILED'` on corrupted/mismatched checksums (including `Buffer.alloc(64, 0)`, where `crypt(Buffer.alloc(44, 0), [0, 0, 0])` sums to `0x8c` / `140 !== 0`) and `'PARSE_FAILED'` when checksum matches on a payload lacking variable tables (`checksumValidNoTables[2] = 0x8c`):
    ```ts
    // Checksum mismatch: crypt(Buffer.alloc(44, 0), [0, 0, 0]) sums to 0x8c (140) !== header[2] (0)
    const allZeroBuf = Buffer.alloc(64, 0);
    assert.equal(WolfSavSaveCodec.sniff(allZeroBuf), false);
    assert.equal(WolfSavSaveCodec.sniff(undefined), false);
    await assert.rejects(
      () => YumeEngine.decodeSaveFile('wolf-sav', undefined as unknown as Buffer),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
    );
    await assert.rejects(
      () => YumeEngine.decodeSaveFile('wolf-sav', allZeroBuf),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'CHECKSUM_FAILED'
    );

    // Checksum matches (header[2] === 0x8c === 140), but decrypted 44B payload has neither Tag-10/flat sysVars nor matrix
    const checksumValidNoTables = Buffer.alloc(64, 0);
    checksumValidNoTables[2] = 0x8c;
    assert.equal(WolfSavSaveCodec.sniff(checksumValidNoTables), false);
    await assert.rejects(
      () => YumeEngine.decodeSaveFile('wolf-sav', checksumValidNoTables),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
    );
    ```

- [ ] 3. **Update host and legacy compiled Node Wolf `.sav` fixtures and add checksum-mismatch rejection tests**:
  - **Files:** **[MODIFY]** [`src/main/save-editor/engine.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.test.ts), **[MODIFY]** [`tests/rpg-wolf-sav.test.js`](file:///d:/Projects/YumeShelf/tests/rpg-wolf-sav.test.js)
  - In `src/main/save-editor/engine.test.ts` (`Unreal GVAS (.sav) & Wolf RPG (.sav) coexistence`):
    - Replace the dummy `const wolfOriginal = Buffer.alloc(64, 0x00)` placeholder with a valid checksummed Wolf RPG `.sav` fixture containing a Tag-10 variable block so `wolfEngine.loadSave('wolf', 'SaveData1.sav')` verifies real Wolf decoding, asserting a concrete decoded variable value (e.g., `expect(loadedWolf.data.variables['7']).toBe(99900)`) alongside `expect(loadedWolf.strategy).toBe('wolf-sav')`.
    - Add a regression test confirming `wolfEngine.loadSave` rejects an invalid/corrupted `.sav` buffer with `SaveCodecError` instead of returning an empty `fields: []` DTO.
  - In `tests/rpg-wolf-sav.test.js`:
    - Compute and write `header[2] = sum(decryptedPayload) & 0xff` before encryption in all three synthetic Wolf RPG `.sav` builders:
      - Tag 10 flat variable array test (`tests/rpg-wolf-sav.test.js:41-56`)
      - Segmented 50-table matrix test (`tests/rpg-wolf-sav.test.js:85-109`)
      - Unified System Variables + Matrix coexistence test (`tests/rpg-wolf-sav.test.js:127-156`)
    - Require `const { SaveCodecError } = require('@yumeshelf/engine');` and add a checksum-mismatch rejection assertion against `strategy.decode(...)` verifying `err instanceof SaveCodecError && err.code === 'CHECKSUM_FAILED'`.

- [ ] 4. **Build compiled main bundle and verify headless, Vitest, and legacy Node Wolf `.sav` suites**:
  - **Files:** None (verification gate)
  - Run the full ticket verification command below to confirm `@yumeshelf/engine`, root `tsc`, `dist/main/`, `src/main/save-editor/engine.test.ts`, `tests/rpg-wolf-sav.test.js`, and `tests/save-editor-contracts.test.js` all pass green.

## Acceptance Criteria
- [x] `WolfSavSaveCodec.sniff(rawBuffer)` accurately distinguishes valid checksummed Wolf RPG `.sav` buffers (Tag-10, flat variable-array, and matrix structures) from `undefined`, truncated, checksum-mismatched, all-zero, checksum-valid table-less (`header[2] === 0x8c`), and Base64/JSON payloads without throwing.
- [x] `WolfSavSaveCodec.decode` throws `SaveCodecError` (`'CHECKSUM_FAILED'` or `'PARSE_FAILED'`) whenever `rawData` is not a `Buffer` (`undefined as unknown as Buffer`) or `< 20` bytes, payload checksum fails, or both `sysVarOffset` and `matrixOffset` are `-1`, eliminating silent empty `{ variables: {} }` returns.
- [ ] Existing valid Wolf RPG decode, surgical update (`applySaveUpdates`), schema extraction, re-encode round-trip tests, and compiled Node tests (`tests/rpg-wolf-sav.test.js`, `tests/save-editor-contracts.test.js`) pass without regression (including CJS `instanceof SaveCodecError` parity).
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/engine test && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck && npm run build:main && npm run test:vitest -- src/main/save-editor/engine.test.ts && pnpm exec cross-env ELECTRON_OVERRIDE_DIST_PATH=. node --test tests/rpg-wolf-sav.test.js tests/save-editor-contracts.test.js`.

## Verification Command
```bash
pnpm --filter @yumeshelf/engine test && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck && npm run build:main && npm run test:vitest -- src/main/save-editor/engine.test.ts && pnpm exec cross-env ELECTRON_OVERRIDE_DIST_PATH=. node --test tests/rpg-wolf-sav.test.js tests/save-editor-contracts.test.js
```
