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
and reads JavaScript syntax trees for script edits and reference checks. The native
build and offline executables work without Node.js, npm, WebView2 or .NET. The C
toolchain builds the Tree-sitter grammars and, for the desktop, QuickJS. The CLI
never runs project scripts.

## Try it offline

1. Select **Dynamics**, then switch **Scenario** from **All OK** to **Faulted**.
   Select an object to inspect resolved properties and bindings. Change a simulated
   value under **Tags** and inspect **Write log**. **Reset** restores start values.
2. Use **Open folder** or **Open ZIP** to inspect another bundle. **Save scenario**
   writes your device and faceplate tag inputs and explicit simulated login as
   JSON. Script tag writes stay out of that file. **Export PNG** writes the displayed screen
   at its engineering resolution. Choose a new file for each export.
3. For an existing SIMATIC SD export, choose **VCI workspace**, select screens,
   review dependencies and optionally choose a faceplate registry. Use **Preview**
   or **Export ZIP bundle**. The original workspace stays unchanged.
4. To edit an open V21.1 bundle with retained sources, use **Project → Create
   editable copy…**. Choose a new folder name ending in `.deifinu`. The copy
   includes files referenced by the bundle and has its own baseline. You can also
   create an empty project or start from a VCI export. **Open folder** reopens
   an existing editable project.
5. Choose **Project → New screen**, **Check changes**, then **Save changes**.
   Add an object and drag it to move it. With the canvas focused, use the arrow
   keys to move or Shift + arrows to resize. Hold Ctrl or Command for ten-pixel
   steps. Review the draft before saving. Use **Advanced batch (JSON)** for other
   [edit operations](../docs/guide/screen-editor-cli.md).
6. Select an object to use **Events**, **Property script** or **Bind tag** where
   available. Use **Project → Global scripts** for shared modules and **Project →
   Internal tags** for tag tables. Update affected references separately when
   renaming or deleting a tag. **View changes**, **Check project** and **Undo last
   save** are in **Project**. Saving reloads the project and resets the simulation.

## Inspect nested screens and faceplates

1. In **Inspect**, click a control inside a window or expand its branch in
   **Objects**. Search keeps the matching control's ancestors visible. Use the
   links above the inspector heading to select a containing window or faceplate.
   Choose **Open owning screen** to work on a nested screen as the main screen.
2. Compare live values with **Exported properties** when they differ. For a
   compiled faceplate, expand **Interface values** or **Local tags** to see
   values for that placement. **Layout issues** lists unresolved targets.
3. Choose **Edit local inputs…** on a resolved faceplate with local tags.
   Check the private tags to set for this placement, enter values and choose
   **Apply inputs**. Uncheck a tag to restore its start value. Linked tags
   take their values from the parent or device. **Save scenario** preserves
   explicit inputs, including zero and false. If a referenced screen or
   definition changes, the desktop skips the stale scenario and lists the
   reason under **Problems**.
4. To change an engineering assignment, select the faceplate container on its
   owning screen in an editable project. Expand **Edit interface** and choose
   a member. Enter a supported Bool, Int or Color value or choose a compatible
   scalar tag from the same device where offered. Choose **Review assignment…**,
   **Check changes** and **Save changes**. The editor checks the captured
   definition before saving. Compiled members stay read-only.

## Run project scripts offline

1. Choose **Script example**. Opening a document starts in **Inspect**. Use
   **Scripts** to review bindings, follow a function link or select a module to
   read its source. Use **Keep Inspect** to leave scripts off.
2. Choose **Run…** and review the code, including imports. Only choose **Allow
   scripts** for a project you trust. Approval covers this run of the displayed
   project's scripts across screens. Opening another document, editing or
   choosing **Inspect** ends the run. There is no saved permission.
3. Try **Press and hold** and watch `Pressed` in **Tags**. **Write trace message**
   adds a line to **Trace**. Choose **Simulated user** to supply a fictional name
   and the role `Can operate`, then try **Guarded action**. These roles have no
   effect on real permissions.
4. Choose **Switch display** in the lower left window. The adjacent window
   changes to **Details ready** while the main screen stays open. Click **Toggle
   bit** twice on the left and once on the right. **Trace** shows independent
   counts of 1, 2 and 1. **Tags** shows the two separate device tag values.
5. **Problems** lists unsupported bindings and failures. Try **Endless loop** in
   the example to see a timeout disable the handler for the rest of the run.
   **Inspect** stops pending work and clears temporary item changes. **Reset**
   restores simulated tag inputs to their starting state.

Supported scripts can read and write simulated tags, update selected item
properties, raise declared faceplate events, navigate and schedule callbacks.
Handlers run in a separate process with a two-second watchdog and a restricted
in-memory module loader. The project API has no access to the filesystem,
network, PLC or TIA. These limits reduce risk but do not make unknown code safe.
See the [isolation details](../docs/architecture.md#native-rust-migration).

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
  converters and expressions. The viewer follows up to eight levels of nested
  windows and faceplates. Direct bidirectional IO is limited to supported screen
  fields. Structured faceplate tag assignments requiring additional type checks
  are blocked. Fonts depend on the machine. Check results in the target Runtime
  before deployment.
- Script simulation supports a subset of Unified. Popups temporarily replace the
  active screen. Only verified same-device window targets, declared faceplate
  events and supported property writes are available. Promises must settle
  during the current turn.
  Use the web editor for its JavaScript language service. Server operations
  cannot run in the simulator.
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
