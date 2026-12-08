# YumeShelf Repository Guidelines

## GitHub CLI

- Always clear `GITHUB_TOKEN` before running `gh` (the sandbox injects a dummy token that causes `401`): `$env:GITHUB_TOKEN=$null; gh <cmd>` (PowerShell) or `env -u GITHUB_TOKEN gh <cmd>` (POSIX).

## Changelogs & Releases

- Every PR modifying app behavior or tracked source files (`src/`, `packages/`, `native/`, `language-packs/`, `package.json`) MUST add `.changes/<slug>.md` with frontmatter `bump: patch | minor | major` and concise technical notes (skip only with the `skip-changelog` PR label).
- Never edit `CHANGELOG.md` or bump `package.json` during feature PRs; at release time follow `.agents/skills/yumeshelf-release/SKILL.md` (`npm run changes:plan`, synthesize `CHANGELOG.md`, and run `npm run release`).

## Architectural Boundaries (`packages/` vs. `src/main/`)

- All headless domain logic MUST reside in `packages/*` (see `packages/README.md` for package ownership and subpath boundaries).
- Keep `src/main/` strictly to thin Electron host adapters (IPC, `utilityProcess` bootstraps, OS/app paths, secret stores); NEVER implement headless domain logic directly in `src/main/`.

## MultiOS Standards (Windows, Linux, macOS)

Reference spec: `docs/specs/02-codebase-readiness-multios/PRD.md`.

- **Paths & Line Endings:** NEVER assume `\`, drive letters, or call `path.win32.*` on generic paths; use `path.normalize` or `normalizeExecutablePath`, and parse both CRLF (`\r\n`) and LF (`\n`).
- **Platform Seams:** NEVER read `%APPDATA%`, `~/Library`, or XDG paths directly in domain logic; route through `IEnvironmentPaths` or `FileSystemProvider`, and isolate OS-specific capabilities behind strategy interfaces (`AppUpdaterStrategy`) or `#[cfg(target_os = "...")]` with defensive stubs.
- **Executables & `.app` Bundles:** NEVER hardcode `.exe`; use `pickPreferredExecutable` across Windows (`.exe`), Linux (ELF, `.sh`, `.appimage`), and macOS (`.app`, Mach-O), intercepting `.app` directories as atomic leaves via `AppBundleInspector`.
- **In-Memory Testability:** Platform-dependent logic MUST accept injectable `targetPlatform` (`= process.platform`) and `IFileSystem` / `MockFileSystemProvider` so all OS paths are testable in-memory on any CI host without leaking host filesystem I/O.
