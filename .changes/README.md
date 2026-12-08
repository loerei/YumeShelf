# Changelog Fragments

Add one `.md` file per PR (e.g. `.changes/utage-save-codec.md`) when modifying app behavior or public APIs:

```markdown
---
bump: minor
---
- [save-codecs] Added headless Unity Utage binary save codec (`unity-utage`).
```

Valid `bump` values: `patch`, `minor`, `major`.

At release time, run `npm run changes:plan` to compute the next SemVer and collect all pending fragments, synthesize the `CHANGELOG.md` entry per [.agents/skills/yumeshelf-release/SKILL.md](../.agents/skills/yumeshelf-release/SKILL.md), and run `npm run release`.
