# Deifinu Rust library and CLI

The Rust workspace builds a [library](src/lib.rs) and a command-line tool
(`deifinu-cli`). Use them to read VCI exports and Saved resources, create
bundles, edit retained SIMATIC SD sources and render a screen to a PNG.
The CLI parses JavaScript for editing and reference checks. It never runs
project scripts.

The [Windows application and Deifinu Web](../README.md) use the React viewer,
simulator and editor. The Rust desktop experiment lives on the
`experimental/rust-native` branch. To read its guide without switching branches,
run `git show experimental/rust-native:rust/README.md` in a checkout with that branch.
See [compatibility checks](PARITY.md) for what the Rust and web tests cover.

## Build and launch

Install current stable Rust with Cargo (edition 2024), a C compiler and a
linker for the Tree-sitter grammars. On Windows use the MSVC Rust toolchain
and Visual Studio C++ build tools. On macOS use the Xcode command line tools.
Offline commands work without Node.js, npm, WebView2, .NET or Siemens software.

From the repository root, run

```sh
cargo build --locked --release
cargo run --locked --release --bin deifinu-cli -- --help
```

The following examples use the Rust executable from `target/release/`.
The Windows distribution includes a different CLI with the same name.
On Windows use `.\target\release\deifinu-cli.exe` explicitly if both are
installed. On Linux and macOS use `./target/release/deifinu-cli`.

### Make an offline CLI ZIP

After the release build, use Git and Python 3.11 or newer from the repository
root. Keep the Cargo cache and the Rust toolchain used for that build.
Choose a new archive name.

```sh
python3 scripts/test-rust-package.py --profile release
python3 scripts/package-rust.py --output rust-cli.zip
```

On Windows use `python` if needed. The unsigned archive targets the build host
and contains the Rust CLI, checksums and notices. It excludes the Openness
worker, Siemens libraries and user projects.

## CLI examples

Use new output paths for each run. These examples use synthetic data.

```sh
deifinu-cli vci inventory examples/render-demo.deifinu/source --json
deifinu-cli vci bundle examples/render-demo.deifinu/source Demo.deifinu --screen Overview --zip --json
deifinu-cli render examples/render-demo.deifinu --screen Dynamics --scenario Faulted --out Faulted.png
deifinu-cli project create Draft.deifinu --from examples/render-demo.deifinu
deifinu-cli project inspect Draft.deifinu --kind screens
deifinu-cli check Draft.deifinu --screen Overview
```

`render` reads a folder or archive and writes a sibling `.layout.json` report.
Use `--model` to include the evaluated scene, or `--language` to choose a
bundle language. Fonts depend on the machine. Check results in the intended
Runtime or on the target panel.

`project create --from` takes a bundle folder or VCI folder. Choose a new
`.deifinu` directory outside the input. To add a screen, save this batch as
`new-screen.json`.

```json
{"operations":[{"op":"createScreen","name":"PanelA","width":800,"height":480}]}
```

```sh
deifinu-cli edit apply Draft.deifinu --ops new-screen.json --dry-run
deifinu-cli edit apply Draft.deifinu --ops new-screen.json
deifinu-cli diff Draft.deifinu
deifinu-cli edit undo Draft.deifinu
```

The [editor](src/edits.rs) patches retained sources, checks the batch and
preserves the original baseline. Undo checks for intervening file changes.
Edit commands print JSON. Exit codes are 0 for success, 1 for an operation
failure and 2 for invalid arguments. Run a subcommand with `--help` to see its
flags. Other commands include `edit screen-file`, `describe item-type`,
`graphics probe` and `tia verify`.

### Work on an open draft from the local CLI

`edit apply --live` requires a compatible Rust editor host such as the one
on the `experimental/rust-native` branch.
The Windows application's own CLI uses a different transport. For a saved
project use the ordinary `edit apply` commands above.

Enable the link in the Rust host and copy its temporary key. Anyone on this
computer with the key can stage changes, including scripts. Use a trusted
local shell, clear the clipboard after pasting and keep the key out of command
history and project files. In Bash, paste the key at the hidden prompt.

```sh
read -rs DEIFINU_LIVE_LINK && export DEIFINU_LIVE_LINK
deifinu-cli edit apply Lab.deifinu --ops edits.json --live --dry-run
deifinu-cli edit apply Lab.deifinu --ops edits.json --live
unset DEIFINU_LIVE_LINK
```

To read a draft screen hash use `{"screen":"Main","operations":[]}` and
include the returned `expectHash` on the next edit. Frames are limited to
1 MiB and batches to 1,024 operations. The authenticated loopback link does
not encrypt local traffic. A lost reply can follow a successful edit.
Inspect the draft before retrying. The CLI never retries or falls back to
writing files in live mode. Review the draft before saving. The link grants
no approval to run scripts or import into TIA Portal.

## Include compiled resources from an offline export

Select the screens for one device and choose the matching `I/<id>/Saved`
folder. Confirm the pair only after checking the project, device and compile
time. Shared screen names do not establish freshness. Choose a new destination
outside both inputs.

```sh
deifinu-cli vci bundle Export Example.deifinu --zip --compiled Project/IM/HMI/I/1/Saved --confirm-unverified-compiled
```

A successful export may include neutral PNG and SVG graphics, localized text
and graphic lists, and decoded faceplates. Review warnings about unsupported
definitions. Missing required graphic or list bindings block publication.
If the compile changes, inspect the folder again.

To retain definitions, choose a dedicated registry outside the compiled
project. Review dependencies, differences and skipped definitions before
registration.

```sh
deifinu-cli faceplates inspect Library Project/IM/HMI/I/1/Saved --type Outer_V_1_0
deifinu-cli faceplates register Library Project/IM/HMI/I/1/Saved --type Outer_V_1_0 --review TOKEN
```

Replace `TOKEN` with the value from inspection. Omit `--type` on both commands
to review all types. A new compile, type selection, destination or registry
revision requires another review. The exported bundle remains self-contained.

## Compare a project with an exported device

Use a saved editable project and a fresh, separate VCI export. Supply the
exact device path from that export, such as `Station/Display` for a PC station.

```sh
deifinu-cli tia readiness Check.deifinu --workspace Export --device Device
```

The report compares the original baseline, retained edits and exported files
for each screen, its text and font libraries and both script modules. A changed
target, missing baseline or ambiguous identity can block comparison. Exit
code 1 indicates a blocked comparison or failure. Check tags, global scripts,
other resources and the live target separately. This advisory command cannot
approve an import or change TIA Portal.

### Prepare a manual SIMATIC SD handoff

The [library's `editor::Handoff` API](src/editor/handoff.rs) supports reviewing
a saved project against a fresh folder export, publishing approved packages
and backups to a new folder, and comparing an independent readback. A caller
must present the proposed changes and obtain approval for each package. Keep
the review and outputs private. The `deifinu.native-handoff.1` plan cannot
authorize direct import. Use the existing [Windows workflow](../docs/guide/screen-editor.md#import-into-tia-portal)
for a human-approved direct import.

## Read from an open TIA Portal project

This read-only path needs validation on Windows x64 with TIA Portal V21.1,
Openness permissions and .NET Framework 4.8. Place the original verified
`worker/` folder beside the Rust CLI. Its files must match
[worker.lock](../worker.lock). Only this worker loads Siemens Openness.
Run `deifinu-cli doctor` to check the files without attaching.

Follow the [live verification checklist](VERIFY-TIA.md) with a disposable
project. Replace `PID`, `PATH`, `DEVICE` and `SOFTWARE` with the exact returned
values. Use the absolute project path and a new ZIP path outside the TIA project.

```sh
deifinu-cli worker list-portals
deifinu-cli live devices --pid PID --json
deifinu-cli live capture --pid PID --project "PATH" --device "DEVICE" --software "SOFTWARE" --output Capture.deifinu --json
```

`live capture` reads the entire HMI before filtering. Repeat `--screen` for
multiple roots. Use `--registry` for an existing local registry or `--vci-only`
to skip automatic Saved discovery. The reader searches the attached project's
`IM/HMI/I/<number>/Saved` folders. Check `compiled.identity` for `verified`
and `compiled.freshness` for `unverified`. A matching saved compile may be stale
even if its device identity is correct. If `compiled` is null, check `warnings`
and whether `--vci-only` was requested.

The reader rejects ambiguous screen names, incomplete exports and mismatched
manifests. It accepts at most 8,192 files, 32 MiB per file and 64 MiB total.
Saved resources have a separate 128 MiB input budget. Treat captures and
diagnostics as private project data. The Rust CLI cannot compile, save or write
back to the Portal project.
