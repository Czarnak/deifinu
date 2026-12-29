# Rust library and CLI compatibility with Deifinu Web

The [Rust CLI](README.md) shares the portable bundle format and retained
SIMATIC SD sources with the React application. The Windows application and
Deifinu Web still run their own interactive editor and simulator. Use the
`experimental/rust-native` branch
for the native desktop experiment.

## What the offline checks cover

| Area | Evidence and limits |
| --- | --- |
| Bundle interchange | The [producer contract](../web/test/producerBundle.contract.test.ts) opens Rust-produced folders and ZIPs with the web loader. It checks localized lists, image identities, missing resources and nested faceplate versions. |
| Source edits | The [editor contract](../web/test/nativeEditor.contract.test.ts) compares the item catalogue and representative edit results, including localizations, bindings and rejected geometry. The [project tests](tests/editor.rs) exercise the CLI and saved drafts. |
| Scenario rendering | The [scene comparison](../web/test/nativeScene.ts) checks demo scenarios across five screens. It covers paint order, visibility, operability, untransformed root bounds, group offsets and selected binding results. The CLI does not execute project JavaScript. |
| Raster output | The [snapshot tests](tests/browser_snapshots.rs) sample flat regions in four browser snapshots and straight arrow strokes in a fifth. They leave text layout, font substitution, display scaling and most edge pixels unverified. |
| Review and handoff | [Readiness checks](src/editor/readiness.rs) compare saved packages with a VCI workspace. [Handoff tests](src/editor/handoff/tests.rs) use synthetic inputs for the library's manual export and readback workflow. Neither path authorizes a Portal write. |
| Live capture protocol | [Synthetic captures](src/worker/capture/tests.rs) exercise matching, file identity and changed inputs. Live Openness access, real project layouts, file sharing and device behavior need separate verification. |

Check the [known limitations](../docs/known-limitations.md) for the application.
Use the [live verification checklist](VERIFY-TIA.md) to assess the Rust reader
on Windows with the pinned worker and a disposable project. Verify compilation
and display behavior independently in Unified Runtime or on the target panel.

## Reproduce the offline checks

Run from the repository root with the [build prerequisites](README.md#build-and-launch),
Python 3.11 or newer and Node.js 24. The contract tests need the absolute path
to the Rust executable. In a POSIX shell, run

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo build --locked --workspace
cargo test --locked --workspace
python3 scripts/test-rust-package.py --profile debug
npm --prefix web ci
DEIFINU_RUST_CLI="$PWD/target/debug/deifinu-cli" npm --prefix web test -- test/producerBundle.contract.test.ts test/nativeEditor.contract.test.ts
```

In PowerShell use `python` if needed and replace the final line with

```powershell
$env:DEIFINU_RUST_CLI = (Resolve-Path .\target\debug\deifinu-cli.exe).Path
npm --prefix web test -- test/producerBundle.contract.test.ts test/nativeEditor.contract.test.ts
```

The Windows reference-stub job separately exercises the .NET producer. A
passing stub build does not verify a live installation.
