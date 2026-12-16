# 02 — Add-on Registry Maintainer Automation & Trusted Auto-Merge

## Epic
PRD: Add-on Platform Heavy-Tool Runtime & Registry Automation (Epic 23)

## Status
planned

## Blocked by
- `01.3.1` — Headless External Executable Schema, Store, Validation & Dual Execution Mode

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve existing `addons/<id>.json` schema validation, `registry.json` build-on-push behavior, and human-review gating for third-party add-ons in `yumeshelf/addon-registry`. Do NOT alter, weaken, or remove existing security checks.

- [ ] 1. **Live `downloadUrl` -> `sha256` Verifier & Schema Parity (`yumeshelf/addon-registry`)**:
  - **Files:** **[NEW]** `yumeshelf/addon-registry:scripts/verify-hashes.mjs`, **[MODIFY]** `yumeshelf/addon-registry:scripts/build-registry.mjs`, **[MODIFY]** `yumeshelf/addon-registry:.github/workflows/registry.yml`, **[MODIFY]** `yumeshelf/addon-registry:manifest.example.jsonc`
  - Update `scripts/build-registry.mjs` to recognize optional `externalExecutable` (`label`, `description?`, `allowedFileNames?`, `required?`) and allow `companion` and `task` manifests declaring `externalExecutable` to omit `variants` (or pass `variants: []`) in addition to omitting `variants[].entryPoint`, keeping 1-to-1 schema parity with `@yumeshelf/addons` (`types.ts` / `manifest-parser.ts`) while still requiring non-empty `variants` when `externalExecutable` is absent.
  - Create `scripts/verify-hashes.mjs` exporting a testable programmatic entrypoint with injectable I/O and timer seams plus an `import.meta.url` CLI entrypoint guard (accepting `--files <path...>` or `--all`) so importing the module in `scripts/verify-hashes.test.mjs` has zero top-level side effects:
    ```javascript
    // Exported seam in yumeshelf/addon-registry:scripts/verify-hashes.mjs
    export async function verifyManifestFiles(
      filePaths,
      {
        fetchImpl = globalThis.fetch,
        maxDownloadBytes = 2 * 1024 ** 3,
        timeoutMs = 60_000,
        maxRedirects = 5,
        sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
      } = {}
    ) { /* ... */ }

    // CLI entrypoint guard:
    if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
      // parse --files / --all and invoke verifyManifestFiles(...)
    }
    ```
    - Guard variant iteration (`const variants = Array.isArray(manifest.variants) ? manifest.variants : []`) so manifest-only `externalExecutable` add-ons with omitted or empty `variants` succeed with 0 downloads to verify.
    - Streams each variant's `downloadUrl` over `https:` only using `redirect: 'manual'` hop-by-hop validation with a strict redirect cap (`MAX_REDIRECTS = 5`, failing non-zero on excess redirects or circular loops), rejecting non-HTTPS redirects and private/loopback hosts, calling `await response.body?.cancel().catch(() => {})` on every redirect, non-2xx error, and size-cap overflow so sockets are never leaked, with bounded transient retries (up to 2 retries with exponential backoff + jitter on `502`/`503`/`504`), computes SHA-256 incrementally without buffering whole archives in memory, enforces a configurable max download size (default `2 GiB`) and per-request inactivity timeout (default `60s`), and fails non-zero on any HTTP error or `sha256` mismatch.
  - Extend `.github/workflows/registry.yml` `validate` job on `pull_request` to compute changed `addons/*.json` files (`git diff --name-only "origin/${{ github.base_ref }}...HEAD" -- 'addons/*.json'`) and run `node scripts/verify-hashes.mjs --files ...` after `node scripts/build-registry.mjs --check`.

- [ ] 2. **Reusable Maintainer Release-to-Registry Workflow & Developer Guide (`yumeshelf/addon-registry`)**:
  - **Files:** **[NEW]** `yumeshelf/addon-registry:.github/workflows/reusable-submit-addon.yml`, **[MODIFY]** `yumeshelf/addon-registry:DEVELOPER_GUIDE.md`
  - Publish a reusable `workflow_call` workflow (`reusable-submit-addon.yml`) accepting inputs (`addon_id`, `manifest_path`, `release_tag`, `registry_repo` default `yumeshelf/addon-registry`, `base_branch` default `main`) and secret (`registry_pr_token`):
    - Bind all `workflow_call` inputs (`inputs.addon_id`, `inputs.manifest_path`, `inputs.release_tag`, `inputs.registry_repo`, `inputs.base_branch`) to step-level `env:` variables rather than interpolating `${{ inputs.* }}` directly inside `run:` shell scripts, and validate `addon_id` against `/^[a-z0-9][a-z0-9-]{1,63}$/` before constructing `addons/<addon_id>.json` or git branch names.
    - Downloads each declared variant asset from the tagged release (or computes SHA-256 from local release artifacts), updates `version` and `variants[].sha256` / `downloadUrl` in `addons/<addon_id>.json`, validates the resulting manifest against `scripts/build-registry.mjs --check`, and opens/updates a PR against `yumeshelf/addon-registry` (branch `chore/bump-<addon_id>-<release_tag>`).
  - Document the copy-paste caller workflow snippet and required fine-grained PAT / GitHub App permissions in `DEVELOPER_GUIDE.md`.

- [ ] 3. **Trusted Auto-Merge Gate for Official `yumeshelf/*` Add-on PRs (`yumeshelf/addon-registry`)**:
  - **Files:** **[NEW]** `yumeshelf/addon-registry:.github/workflows/trusted-automerge.yml`, **[NEW]** `yumeshelf/addon-registry:scripts/trusted-automerge-check.mjs`, **[NEW]** `yumeshelf/addon-registry:.github/CODEOWNERS`
  - Extract the official `yumeshelf/*` URL allowlist and manifest trust-gate evaluation into **[NEW]** `yumeshelf/addon-registry:scripts/trusted-automerge-check.mjs` exporting `isOfficialYumeShelfUrl(rawUrl: string): boolean` and `isTrustedOfficialManifest(manifest: unknown): boolean` with a CLI entrypoint invoked directly by `.github/workflows/trusted-automerge.yml` (single source of truth shared with `scripts/verify-hashes.test.mjs`).
  - Enforce strict GitHub Actions workflow-isolation invariants in `.github/workflows/trusted-automerge.yml`:
    - Run with `on: pull_request` (same-repo PRs receive `permissions: { contents: write, pull-requests: write }`, while fork PRs are automatically restricted to read-only) OR, if `on: pull_request_target` is used:
      - NEVER invoke `actions/checkout` on `github.event.pull_request.head.sha` or `head.ref` (check out ONLY the default base branch `main`, or use no checkout at all).
      - Gate the job at the top level on `github.event.pull_request.head.repo.full_name == github.repository` (rejecting all untrusted fork PRs before any step runs).
      - Fetch changed file lists and modified `addons/<id>.json` contents exclusively via read-only GitHub API calls (`gh api` / `github.rest.pulls.listFiles` + `github.rest.repos.getContent` with `ref: head.sha`) and parse them as inert JSON via `JSON.parse` — NEVER executing scripts from the PR head.
  - Enforce strict trust preconditions before enabling auto-merge (`gh pr merge --auto --squash`) on a PR:
    1. PR originates from a branch inside `yumeshelf/addon-registry` (not an untrusted fork) OR is authored by an allowlisted official `yumeshelf` automation bot/maintainer account.
    2. Changed files list contains ONLY `addons/<id>.json` files (zero edits to `.github/`, `scripts/`, `registry.json`, or other files).
    3. Every modified manifest's `repositoryUrl`, every `variants[].downloadUrl` (guarding `const variants = Array.isArray(manifest.variants) ? manifest.variants : []` so manifest-only `externalExecutable` add-ons do not crash on `undefined`), and optional doc URLs strictly match `https://github.com/yumeshelf/<repo>/...` or `https://raw.githubusercontent.com/yumeshelf/<repo>/...` (host + org allowlist parsed via `new URL()`, rejecting embedded credentials `parsed.username !== '' || parsed.password !== ''` and empty `<repo>` segments, never substring regex).
    4. All required `validate` checks (`build-registry.mjs --check` + live `verify-hashes.mjs`) pass.
  - Third-party community PRs (any non-`yumeshelf` `downloadUrl` or fork PR) MUST skip auto-merge and remain gated on human maintainer approval via `CODEOWNERS`.

- [ ] 4. **Automated Verification & Fixture Tests (`yumeshelf/addon-registry`)**:
  - **Files:** **[NEW]** `yumeshelf/addon-registry:scripts/verify-hashes.test.mjs`
  - Add Node `node:test` tests importing `verifyManifestFiles` directly from `./verify-hashes.mjs` (passing a deterministic `fetchImpl` stub, no-op `sleepFn`, and small `maxDownloadBytes` for size-cap overflow tests rather than mutating `globalThis.fetch` or waiting on real retry backoff timers) and importing `isOfficialYumeShelfUrl` / `isTrustedOfficialManifest` directly from `scripts/trusted-automerge-check.mjs` (never a duplicated inline copy) verifying: (a) matching `sha256` passes; (b) mismatched `sha256`, HTTP 404, non-HTTPS URL, size-cap overflow, and exceeding `MAX_REDIRECTS` (or circular redirect) fail non-zero deterministically; (c) `isOfficialYumeShelfUrl` accepts `https://github.com/yumeshelf/addon-xunity-autotranslator/releases/download/...` and rejects spoofed hosts, embedded credentials, and empty `<repo>` segments (`https://github.com.evil.example/yumeshelf/...`, `https://evil.example/https://github.com/yumeshelf/...`, `https://user@github.com/yumeshelf/`); (d) a manifest-only `companion` or `task` manifest declaring `externalExecutable` with omitted `variants` passes both `build-registry.mjs --check` and `verify-hashes.mjs` while invoking the stubbed `fetch` 0 times, `build-registry.mjs --check` rejects a `companion` or `task` manifest with omitted `variants` when `externalExecutable` is absent, and `isTrustedOfficialManifest` handles omitted `variants` without throwing and still rejects a non-`yumeshelf/*` `repositoryUrl`; (e) static workflow-isolation test reading `.github/workflows/trusted-automerge.yml` from disk and asserting either `on: pull_request` (no `pull_request_target` trigger) or, if `pull_request_target` is present, that `actions/checkout` never references `head.sha` / `head.ref` and the job-level `if:` condition enforces `github.event.pull_request.head.repo.full_name == github.repository`.

## Acceptance Criteria
- [ ] `node scripts/build-registry.mjs --check` validates `externalExecutable` manifests (including manifest-only `companion`/`task` manifests with omitted `variants`) and rejects omitted `variants` when `externalExecutable` is absent, while validating existing `addons/*.json` manifests cleanly.
- [ ] `scripts/verify-hashes.mjs` exports `verifyManifestFiles(filePaths, { fetchImpl, maxDownloadBytes, timeoutMs, maxRedirects, sleepFn })` with an `import.meta.url` CLI entrypoint guard, handles omitted/empty `variants` with 0 downloads, streams `downloadUrl` assets, fails on SHA-256 mismatch or non-HTTPS/oversized assets, and runs on PRs for changed `addons/*.json` files.
- [ ] `reusable-submit-addon.yml` is documented in `DEVELOPER_GUIDE.md` so maintainers can trigger automated version/hash PRs on tag push.
- [ ] `trusted-automerge.yml` enforces workflow isolation (`on: pull_request`, or `on: pull_request_target` with base-branch-only/no checkout, top-level `head.repo.full_name == github.repository` guard, and read-only GitHub API manifest fetching), invokes `scripts/trusted-automerge-check.mjs` (shared directly with `scripts/verify-hashes.test.mjs`), and auto-merges ONLY verified PRs touching exclusively official `yumeshelf/*` manifests while keeping third-party PRs gated on human review.
- [ ] Execute automated verification command in `yumeshelf/addon-registry`: `node scripts/build-registry.mjs --check && node --test scripts/verify-hashes.test.mjs`.

## Verification Command
```bash
node scripts/build-registry.mjs --check && node --test scripts/verify-hashes.test.mjs
```
