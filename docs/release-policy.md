# YumeShelf Release & Changelog Policy

## Versioning
YumeShelf follows Semantic Versioning (`SemVer`: `major.minor.patch`). Next-version computation is deterministic via `scripts/changes.js` using the highest `bump` across all pending fragments in `.changes/`.

## PR Fragment Contract
- Any PR modifying tracked source files (`src/`, `packages/`, `native/`, `language-packs/`, `package.json`) must add a fragment file `.changes/<short-slug>.md` (unless labeled `skip-changelog` for non-user-facing chores).
- Required format:

```markdown
---
bump: patch | minor | major
---
- [subsystem] Concise factual note of what changed.
```

- Do not edit `CHANGELOG.md` or bump `package.json` during feature PRs.

## Editorial Changelog Format (At Release Time)
`CHANGELOG.md` uses a two-tier structure under `## [<version>] - working`:

### `### What Changed` (End Users)
- One short clause per bullet (roughly 5 to 12 words), plain user outcome, zero internal architecture or codec jargon.
- Keep user-visible boundaries (file extensions, feature area, or scope qualifiers like `standard` or `encrypted`) without hype, exclamation marks, emojis, or em dashes.

### `### For the Nerds` (Developers)
- Group by subsystem tag (`[save-codecs]`, `[save-editor]`, `[ui]`, `[updates]`, `[resolver]`, etc.).
- State architectural changes and verified scope directly; omit WIP regressions fixed before merge, internal ref trivia, and routine test/lint churn.

## Cutting a Release
1. Run `npm run changes:plan` to compute the next SemVer and inspect all pending `.changes/*.md` fragments.
2. Synthesize one `## [<nextVersion>] - working` entry at the top of `CHANGELOG.md` following the editorial rules above.
3. Run `npm run release` (or `npm run release <version>` to override). The release orchestrator bumps `package.json`, compiles release notes and marks the version released in `CHANGELOG.md`, syncs locale/pack metadata, consumes `.changes/*.md`, commits, and pushes tag `v<version>` to trigger `.github/workflows/release.yml`.
