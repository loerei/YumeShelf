# @yumeshelf/addons Guidelines

## Manifest Schema Single Source of Truth

- `src/manifest-parser.ts` (with sibling `src/items-manifest-parser.ts`) is the sole canonical validator for `AddonManifest`.
- NEVER duplicate manifest schema validation rules by hand in `yumeshelf/addon-registry` or external consumers.
- Keep manifest parser modules free of third-party runtime imports (use `import type` for workspace packages and Node built-ins only) so the standalone validator bundle stays zero-dependency.
- Whenever manifest schema types or parser rules change:
  1. Run `pnpm --filter @yumeshelf/addons build` to regenerate `dist/manifest-validator.mjs`.
  2. Sync the rebuilt `dist/manifest-validator.mjs` to `yumeshelf/addon-registry/scripts/vendor/manifest-validator.mjs`.
  3. Run `node scripts/build-registry.mjs --check && node --test scripts/verify-hashes.test.mjs` in `addon-registry`.
- If a manifest fails validation after syncing, fix the manifest or parser mismatch in `@yumeshelf/addons` and re-sync; NEVER edit `scripts/vendor/manifest-validator.mjs` by hand.
