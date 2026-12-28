# Native Deifinu preview

The Rust workspace builds a native desktop app (`deifinu`) and a command-line tool
(`deifinu-cli`). Both use the same Rust project store, bundle reader, simulator and
renderer. The desktop uses egui and opens the synthetic example on first launch.
The current Windows release and Deifinu Web remain available during the migration.

## Build and launch

Install current stable Rust with Cargo (edition 2024), a C compiler and a linker.
On Windows use the MSVC Rust toolchain and Visual Studio C++
build tools. On macOS use the Xcode command line tools. On Linux the desktop needs
OpenGL, X11 or Wayland, and installed fonts. The Browse button uses the desktop
file dialog. On Linux you can enter paths directly if the XDG portal is unavailable.

Run from the repository root.

```sh
cargo build --locked --release
cargo run --locked --release --bin deifinu
```

The two executables are in `target/release/`. Pass a folder or archive as the
desktop's first argument to open it at startup. For a CLI-only build use
`cargo build --locked --release --no-default-features --bin deifinu-cli`.

The [native editor](src/edits.rs) handles screen operations, localized text and
fonts, internal tags, global scripts and import checks. It patches retained YAML
and reads JavaScript syntax trees for script edits and reference checks. Project
scripts remain disabled in the preview. The native build and offline executables
work without Node.js, npm, WebView2 or .NET. The C toolchain builds the Tree-sitter
grammars.

## Try it offline

1. Select **Dynamics**, then switch **Scenario** from **All OK** to **Faulted**.
   Select an object to inspect resolved properties and bindings. Change a simulated
   value under **Tags** and inspect **Write log**. **Reset** restores start values.
2. Use **Open folder** or **Open ZIP** to inspect another bundle. **Save scenario**
   writes explicitly supplied tag values as JSON. **Export PNG** writes the displayed screen
   at its engineering resolution. Choose a new file for each export.
3. For an existing SIMATIC SD export, choose **VCI workspace**, select screens,
   review dependencies and optionally choose a faceplate registry. Use **Preview**
   or **Export ZIP bundle**. The original workspace stays unchanged.
4. To edit, use **Project → Create empty project** or **Create from VCI or bundle**.
   Select a new folder name ending in `.deifinu`. Work on a copy while evaluating
   the preview. Opening a bundle for inspection keeps the editing controls disabled.
5. Choose **Project → New screen**, **Check changes**, then **Save changes**.
   Add an object and select it to change its position or size. Use **Advanced batch
   (JSON)** for other [edit operations](../docs/guide/screen-editor-cli.md).
   **View changes**, **Check project** and **Undo last save** are in **Project**.
   Saving reloads the project and resets simulated values.

## CLI examples

These commands assume the Rust CLI is on PATH. Use a fresh output directory for
each run. The render command also writes a sibling `.layout.json` report.

```sh
deifinu-cli --help
deifinu-cli vci inventory examples/render-demo.deifinu/source --json
deifinu-cli vci bundle examples/render-demo.deifinu/source Demo.deifinu --screen Overview --zip --json
deifinu-cli render examples/render-demo.deifinu --screen Dynamics --scenario Faulted --out Faulted.png
deifinu-cli project create Draft.deifinu --from examples/render-demo.deifinu
deifinu-cli project inspect Draft.deifinu --kind screens
deifinu-cli check Draft.deifinu --screen Overview
```

For example, save this batch as `new-screen.json`.

```json
{"operations":[{"op":"createScreen","name":"PanelA","width":800,"height":480}]}
```

```sh
deifinu-cli edit apply Draft.deifinu --ops new-screen.json --dry-run
deifinu-cli edit apply Draft.deifinu --ops new-screen.json
deifinu-cli diff Draft.deifinu
deifinu-cli edit undo Draft.deifinu
```

Edit commands print JSON. Exit codes are 0 for success, 1 for an operation failure
and 2 for invalid arguments. Run a subcommand with `--help` for the supported flags.
Additional commands cover standalone screen edits, item descriptions, faceplate
registries, compiled graphics inspection and offline screen comparisons.

## Migration boundaries

- The native renderer supports a subset of controls, faceplates, tag bindings,
  converters and expressions. Scenario export covers scalar tag inputs only. Simulated
  users and faceplate-local scenario inputs still need the existing viewer. Fonts depend on the machine. Check results in the
  target Runtime before deployment. Structured faceplate tag assignments requiring
  additional type checks are blocked.
- Project scripts may be edited as source. The native app does not execute them.
  Use the existing viewer for script simulation with the separate script approval.
- The Rust CLI can query the pinned Windows x64 .NET Framework 4.8 worker with
  `worker ping`, `worker list-portals` and `live devices`. The original verified
  `worker/` directory must be beside the executable and match [worker.lock](../worker.lock).
  Only that worker loads Siemens Openness. Live queries need the existing Windows
  prerequisites and permissions.
- Use the existing Windows app for full Saved resource pairing, live capture,
  import planning and human-approved TIA imports. The Rust preview cannot write to
  TIA Portal. Its `tia verify` command compares two exported screens offline.
- The standalone browser viewer still uses React. Packaging, automatic updates
  and the Windows release workflow continue to target the existing app.

See [CONTRIBUTING.md](../CONTRIBUTING.md#native-rust-preview) for verification.
