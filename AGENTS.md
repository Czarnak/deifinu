# AGENTS.md

Deifinu inspects and edits WinCC Unified HMI projects and runs portable bundles offline. Start with [CONTRIBUTING.md](CONTRIBUTING.md) for repository rules, [the architecture guide](docs/architecture.md) for component contracts, and [known limitations](docs/known-limitations.md) for verified scope.

## Where to make changes

- `src/Deifinu.App/` hosts the WPF and WebView2 desktop app. `src/Deifinu.Cli/` provides automation. Shared .NET behavior and desktop host messages belong in `src/Deifinu.Core/`.
- `web/src/` contains the React/Vite viewer, simulator, and editor. Reuse the shared TypeScript editor logic in `web/src/editor/` for browser and CLI behavior. The desktop embeds the web build, so check both host modes when changing shared UI or transport code.
- `src/Deifinu.Worker/` is the only process that loads Siemens Openness. It targets .NET Framework 4.8 x64 and uses NDJSON over stdio. Keep `src/Deifinu.Contracts/` limited to that worker protocol. Keep worker changes focused and follow the `worker.lock` checks in [CI](.github/workflows/ci.yml) when its binaries change. The stable worker path and binary identity matter to the Openness AllowList.
- `src/Deifinu.Rdf/` reads Saved compiled resources independently of the bundle format. Keep engineering edits in the retained SIMATIC SD sources. Compiled resources enrich the render projection.
- [schema/](schema/README.md) defines the bundle format. Edit the schemas and regenerate types and validators with `npm --prefix web run generate`. Update affected producers, consumers, and synthetic fixtures together, and verify that supported older bundles still open.

## Setup and verification

Run the commands below from the repository root. Use Node.js 24 with npm for the web and CLI editor builds. Use Windows x64, PowerShell 7, and the exact .NET SDK in [global.json](global.json) for the .NET workflow. Running the desktop UI also requires WebView2 Evergreen Runtime.

### Web

```powershell
npm --prefix web ci
npm --prefix web run typecheck
npm --prefix web run lint
npm --prefix web test
npm --prefix web run build
```

Use `npm --prefix web run dev` for the standalone viewer and open the synthetic bundle in `examples/render-demo.deifinu/`. To run a single Vitest file, use `npm --prefix web test -- test/<name>.test.ts`. For screenshot or site changes, follow [the Visual workflow](.github/workflows/visual.yml) for the pinned Playwright container, separate `web/visual` install, and relevant test suite.

### .NET without Siemens software

```powershell
dotnet build reference-stubs/Deifinu.ReferenceStubs.slnx -c Release
pwsh -NoProfile -File scripts/verify-reference-stubs.ps1 -Configuration Release
npm --prefix web ci
npm --prefix web run build
dotnet build Deifinu.slnx -c Release /p:UseTiaPortalReferenceStubs=true
dotnet test tests/Deifinu.Tests/Deifinu.Tests.csproj -c Release --no-build
```

The solution build needs the web npm dependencies to generate the CLI editor. Build `web/dist` first so the desktop build can embed it. Add `--filter 'FullyQualifiedName~Name'` to narrow the .NET test run. Use [CI](.github/workflows/ci.yml) for the full check matrix and [the stub README](reference-stubs/README.md) when changing compile references.

### Live integration

Live Openness verification uses TIA Portal V21.1. Build with `/p:UseTiaPortalReferenceStubs=false` and use `TiaPortalV21_1Dir` for nonstandard installations. Report stub builds, live Openness checks, and WinCC Unified Runtime or panel checks according to what actually ran. Use a disposable project for import verification. An agent can prepare a TIA import plan. A person approves the reviewed target in the desktop app. Preserve that approval and the separate approval for running project scripts. See [the editor guide](docs/guide/screen-editor.md#import-into-tia-portal).

## Changes and commits

- Follow [.editorconfig](.editorconfig) and [.gitattributes](.gitattributes). The .NET build treats warnings as errors. Use a focused test first where feasible for changed logic, then run the checks for the layers touched. Update [the user guide](docs/guide/index.md) when a user-facing workflow changes.
- Use only synthetic examples and test fixtures in Git. Keep real project exports and private diagnostics local under ignored `priv/`. Never commit or redistribute installed Siemens assemblies.
- Run `pwsh -NoProfile -File scripts/check-private-data.ps1` before committing. Use `<type>: <description>` for commit messages and stage only the intended changes.
- Follow [the release workflow](.github/workflows/release.yml) for packaging and release checks. Get explicit authorization before pushing, publishing, or creating a release draft.
