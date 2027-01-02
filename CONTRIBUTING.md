# Contributing to Deifinu

## Report a problem or suggest a feature

We welcome [bug reports and feature requests](https://github.com/Czarnak/deifinu/issues/new/choose).
For a bug, include the version, how you ran Deifinu, the steps you took, what you expected and what happened.
Start with **Open example** or describe a small synthetic project. For a feature request, explain the task
and what would make it easier.

Issues are public. Leave out customer files, exports, screenshots, identifiers, personal paths, credentials
and raw logs. Review any copied diagnostics locally and remove sensitive details before sharing.
Follow the [security policy](SECURITY.md) for suspected vulnerabilities and the
[code of conduct](.github/CODE_OF_CONDUCT.md) for behavior concerns.

## Code changes

Only maintainers and invited collaborators should open pull requests. Start with an issue if you would
like to propose a change. Dependabot opens dependency updates separately for maintainer review.
See the [architecture guide](docs/architecture.md) for the component boundaries.

## Prerequisites

| Tool                                                 | Needed for                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------ |
| Windows 10/11 x64                                    | The .NET parts (worker, desktop app, CLI).                                     |
| [.NET 10 SDK](https://dotnet.microsoft.com/download) | Install the exact SDK version in [global.json](global.json). |
| [Node.js 24](https://nodejs.org/) (with npm)         | Building the web UI and the CLI editor, and running web tests.                |
| PowerShell 7 (`pwsh`)                                | The repository scripts in `scripts/`.                                          |
| Rust via rustup, MSVC x64 and the Windows SDK         | Native CLI development, the Windows comparison job and optional native staging. |
| TIA Portal V21.1 with Openness _(optional)_          | Building against the installed API and verifying the live integration.        |

## Build and test

Run the commands from the repository root unless noted. The [CI workflow](.github/workflows/ci.yml)
includes the stub build, web checks, worker verification and private-data guard.

### .NET without TIA Portal (reference stubs)

This is how CI builds. The code compiles against compile-only stubs of the Openness API in `ref/`; no Siemens
software is needed.

```powershell
dotnet build reference-stubs/Deifinu.ReferenceStubs.slnx -c Release
pwsh -NoProfile -File scripts/verify-reference-stubs.ps1 -Configuration Release
npm --prefix web ci
npm --prefix web run build
dotnet build Deifinu.slnx -c Release /p:UseTiaPortalReferenceStubs=true
pwsh -NoProfile -File scripts/verify-worker-lock.ps1
dotnet test tests/Deifinu.Tests/Deifinu.Tests.csproj -c Release --no-build
```

The second command checks that the committed stub DLLs in `ref/` match the sources in `reference-stubs/`.

### .NET with TIA Portal V21.1 installed

Select the installed V21.1 Openness assemblies explicitly. For a non-default installation, set `TiaPortalV21_1Dir`
to its `PublicAPI\V21.1\net48` directory.

```powershell
npm --prefix web ci
npm --prefix web run build
dotnet build Deifinu.slnx -c Release /p:UseTiaPortalReferenceStubs=false
dotnet test tests/Deifinu.Tests/Deifinu.Tests.csproj -c Release --no-build
```

Never commit or redistribute Siemens assemblies.

The .NET build embeds the shared TypeScript editor into the CLI. The installed CLI uses ClearScript V8 without Node.js.

### Web UI (any OS)

```sh
cd web
npm ci
npm run typecheck
npm run lint
npm test
npm run build            # output: web/dist
```

`npm run build` writes the UI to `web/dist`. The desktop app copies it into its `wwwroot` folder at build time if
`web/dist/index.html` exists; otherwise the app window shows "UI not built: run npm run build in web/".

To preview the standalone site, run `npm run build:site` and `npm run preview:site` from `web/`, then
open `http://127.0.0.1:4180/deifinu/`. The site build replaces `artifacts/site` with the landing page,
viewer, guide and versioned schemas.

### Testing the Rust CLI candidate on Windows

The default distribution still uses `src/Deifinu.Cli`. Install the toolchain pinned in
[`rust-toolchain.toml`](rust-toolchain.toml) with the x64 MSVC host. Install the C++ build
tools and Windows SDK for the C parsers, linker and resource compiler. Run from the root
with the reference stubs and web dependencies prepared as above.

```powershell
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace -- --test-threads=1
```

Follow the [executable comparison instructions](tests/contracts/cli/README.md) to check
the managed and Rust implementations against the same projects. For an isolated package
rehearsal, build the desktop with its locked worker and substitute the Rust CLI at staging.

```powershell
$stage = ./scripts/pack.ps1 -NativeCli -StageOnly
./tests/release/Test-NativeCliStage.ps1 -StageRoot $stage.StageRoot
& (Join-Path $stage.MergedPayload 'deifinu-cli.exe') --help
```

The rehearsal writes a fresh portable installation under `artifacts/pack/`. Use the
absolute executable path so PATH cannot select a different installation. The stage
contains the build manifest, dependency notices and distribution inventory. Review
changes to the Rust toolchain, locked package graph and attribution files together
with [the native notices inventory](docs/rust-distribution-notices.json).
The CLI links the MSVC C runtime statically. Staging checks the Windows imports and
rejects an added runtime DLL dependency. Review toolset redistribution terms before
switching the release path. The notice generator reads the standard library's
`COPYRIGHT-library.html` from the pinned toolchain's `rust-docs` component.
The native option cannot create an installer, publish an update or promote the candidate.

### Web dev server

```sh
cd web
npm run dev
```

This serves the UI in Deifinu Web mode (no desktop host). Open the printed local URL in a browser and use
"Open bundle" with `examples/render-demo.deifinu/`.

### Browser and HMI tests

Use the pinned Linux Playwright image in [the workflow](.github/workflows/visual.yml).
From the repository root, install both dependency sets with `npm --prefix web ci` and
`npm --prefix web/visual ci`. Run `npm --prefix web run build:site` and then
`npm --prefix web/visual test` for all three suites, or run one suite after its preparation step.

| Suite | Preparation in `web` | Command from the repository root |
| --- | --- | --- |
| Cross-browser compatibility | `npm run build:site` | `npm --prefix web/visual run test:compatibility` |
| Browser integration | `npm run build:site` | `npm --prefix web/visual run test:integration` |
| HMI rendering fidelity | `npm run generate` | `npm --prefix web/visual run test:fidelity` |

Pass filters to the individual suite, for example
`npm --prefix web/visual run test:integration -- script-worker.spec.mjs`.
The `smoke` script also needs `build:site` because it uses the integration servers.

Use `site/*.site.mjs` for user journeys on the assembled site in Chromium, Firefox and WebKit.
Tag site checks that only need Chromium with `@integration`. They run alongside the viewer's
`*.spec.mjs` tests. Keep shared workspace controls in `web/visual/workspace.mjs`.

The `fidelity/*.fidelity.mjs` tests mount the production renderer in a separate test page at
native resolution. They use synthetic bundles and the committed PNGs in `web/visual/snapshots/`.
Inspect the expected, actual and diff images before updating a baseline for an intentional
change to HMI rendering. A change to workspace navigation should leave those PNGs untouched.

### Optional local replay

Optional local replay checks use separate fixtures. From `web/`, set the path to your own authorized
test data for each run. Keep these files outside the tracked tree.

```powershell
$env:DEIFINU_PRIVATE_CORPUS = (Resolve-Path 'C:\fixtures\render.deifinu').Path
npm test -- test/privateRenderCorpus.test.ts
$env:DEIFINU_PRIVATE_CORPUS = (Resolve-Path 'C:\fixtures\compiled-bundle-v04').Path
npm test -- test/privateLiveCorpus.test.ts
Remove-Item Env:DEIFINU_PRIVATE_CORPUS
```

The first check opens the render archive. The second evaluates bindings from a complete local 0.4
bundle folder or archive. Both report aggregate results. Keep fixture files and private diagnostics local.

## The private-data rule

Deifinu is developed against real projects, but **no real project data may enter the repository**.

- Private material lives only in `priv/`, which is git-ignored. Never copy, quote or reference anything from it:
  no faceplate names, screen names, tag names or other data from real projects.
- Use synthetic examples only (for example `Demo.Motor1.Running`, faceplate `Motor` version `V1.0.2`).
- A reserved private token must never appear in any file. The guard script knows it; run the guard before every
  commit:

    ```powershell
    pwsh -NoProfile -File scripts/check-private-data.ps1
    ```

    It checks every tracked and not-ignored file, both on disk and as staged, fails if anything under `priv/` is
    tracked or if the token appears in a file name or file content. The guard prints only locations and redacts
    the token when it appears in a path.

    To review committed changes before pushing, add `-CommitRange 'origin/main..HEAD'`. This also checks the
    changed paths, file contents, and messages in each included commit. CI passes the pushed or pull request range.

## Commits

Commit messages use the format `<type>: <description>`, for example `feat: add listPortals worker method`.

Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`.

## Code style

- `.editorconfig` defines indentation and line endings; `.gitattributes` normalizes line endings in Git.
- PowerShell and Windows command scripts use CRLF line endings; all other text files use LF.
- .NET projects build with warnings as errors.
- Write tests first where there is logic.
