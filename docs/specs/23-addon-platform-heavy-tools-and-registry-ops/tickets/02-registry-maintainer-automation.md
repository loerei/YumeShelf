# 02 — Add-on Registry Maintainer Automation & Trusted Auto-Merge

## Epic
PRD: Add-on Platform Heavy-Tool Runtime & Registry Automation (Epic 23)

## Status
planned

## Blocked by
None — can start after Epic 22 merges into `main` and `!REC` runs

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Reusable Maintainer Release-to-Registry PR Action**:
  - **Target Area / Seam:** External repo `yumeshelf/addon-registry` (reusable GitHub Actions workflow & `DEVELOPER_GUIDE.md` update) (TBD post-`!REC`)
  - Publish a reusable workflow / template allowing third-party add-on maintainers to automatically download their tagged release archive, compute `sha256`, validate `manifest.json`, and open an update PR against `yumeshelf/addon-registry/addons/<id>.json` without manual JSON editing.
- [ ] 2. **Trusted Auto-Merge Gate for Official `yumeshelf/*` Add-on PRs**:
  - **Target Area / Seam:** External repo `yumeshelf/addon-registry` (`.github/workflows/` & branch protection / CODEOWNERS) (TBD post-`!REC`)
  - Enforce automated manifest schema, HTTPS URL, and `sha256` download-hash verification on all registry PRs, enabling auto-merge exclusively for verified PRs updating official `yumeshelf/*` add-on entries while retaining manual human review for third-party community add-ons.

## Acceptance Criteria
- [ ] Community maintainers can trigger automated version/hash PRs to `yumeshelf/addon-registry` via tag push using the documented workflow template.
- [ ] Official `yumeshelf/*` add-on release PRs pass live `sha256` verification and auto-merge cleanly without manual intervention, while third-party PRs remain gated on maintainer approval.
- [ ] Execute automated verification command: `yumeshelf/addon-registry` CI validation checks pass on both official and community test PR fixtures (exact commands finalized post-`!REC`).

## Verification Command
```bash
# Finalized post-!REC against yumeshelf/addon-registry CI scripts
```
