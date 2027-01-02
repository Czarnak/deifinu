# Rust CLI candidate

The Windows x64 release still uses the managed CLI. This workspace is for offline
compatibility work on **disposable copies of synthetic projects**. Do not put its
executable on PATH, copy it into an installation or use it to edit working projects.
It does not yet participate in desktop update coordination or guarantee compatible
writes, undo or recovery.

Run from the repository root with the MSVC build tools. The root toolchain file
pins Rust, rustfmt and Clippy. The package's `rust-version` is the minimum compiler
declared by the historical source.

```powershell
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo build --locked --release --workspace
.\target\release\deifinu-cli.exe --help
```

The [process comparison suite](../tests/contracts/cli/README.md) runs the candidate
and an explicit managed reference on equivalent copies. Run individual cases while
porting. Passing Rust tests alone does not establish parity.

## Provenance and limits

The workspace recovers the reusable library, offline command handlers and tests
from `28f639f59d593b69b7ae1f67ceb412e45fe91bbf`. It reads shared schemas and
synthetic fixtures directly from this repository. It retains the property conversion
helpers and Windows language ID data needed to read the saved engineering sources.
Project JavaScript is parsed as text and is never executed.

- Help describes the target CLI contract, including operations still unavailable
  in this candidate. Command parsing, output, doctor and startup remain incomplete.
  The version, paths and diagnostics may differ from the installed CLI.
- VCI, RDF, faceplates, project intake, inspection and edits need comparison with
  the current desktop. Newer workspace limits and guard behavior need verification.
- There is no native renderer, desktop executable, worker launcher or live transport
  in this build. Worker and live commands are unavailable. `edit apply --live`
  returns an error without applying the operation to disk.
- The historical offline readiness report cannot substitute for an import plan.
  TIA changes and approvals remain outside this candidate.
