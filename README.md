# Deifinu

_Pronounced "day-ih-FEE-noo". It is "Unified" spelled backwards._

**Inspect, simulate and edit WinCC Unified screens offline.** Open a portable bundle on the Windows desktop or in Deifinu Web. Try tag changes, inspect bindings and test supported scripts without installing Siemens software.

## Native Rust preview

This branch includes a native Rust desktop UI and CLI for offline viewing, tag simulation,
VCI export and project editing. Both use a native Rust editor. With stable Rust and
a C toolchain installed, run this command from the repository root to open the built-in example.

```sh
cargo run --locked --release --bin deifinu
```

Choose **Script example → Run…** to review the code. **Allow scripts** starts an
offline simulation for this run. Only run code you trust. Try **Switch display**
to change the adjacent screen window or the two **Toggle bit** buttons to
compare faceplate instances in **Trace**. **Inspect** stops the simulation.

Choose **Project → Create editable copy…** to try the native editor. Place objects
from **Toolbox**, check each edit and apply it to a draft. **Simulate** previews
the draft. **Save project…** reviews all applied edits together.
The [Rust guide](rust/README.md) covers project references, recovery, offline
packages, CLI commands and simulation limits. Compare saved screens with a
fresh VCI export or pair that export with a matching offline Saved folder
for graphics, lists and faceplates. The Windows preview also includes a read-only Portal capture
path that needs live validation. The preview cannot import into TIA Portal.
The rest of this page describes the existing Windows release and Deifinu Web.

## Try the example

1. On Windows 10 or 11 x64, use the per-user Setup or extract the entire portable ZIP to a writable folder and run `Deifinu.exe`. The desktop viewer needs Microsoft Edge WebView2 Evergreen. [Installation and offline prerequisites](docs/guide/installation.md)
2. Choose **Open example** and select **Dynamics** in the **Screen** list. The desktop example is built in and works offline.
3. Switch **Scenario** from **All OK** to **Faulted**. In English, **Ready** changes to **Needs attention** and a green indicator turns red. Select the indicator to inspect its **Bindings**.

In Deifinu Web, start at step 2. Load the site and example before going offline and keep the tab open. The browser can open local bundles and download edited projects as ZIP files.

## Choose a workflow

| What you have | Where to start |
| --- | --- |
| A portable bundle | Choose **Open bundle** for a folder containing `bundle.json` or **Open ZIP bundle** for a `.deifinu` or `.zip` archive. [Inspect a screen](#inspect-screens-offline) |
| A WinCC Unified VCI export | Use **Open VCI workspace** in the desktop app. Add the matching Saved compile to include graphics, lists and faceplates. [Capture and reopen a bundle](docs/guide/installation.md#open-a-compiled-capture-offline) |
| An idea for a screen or a project with retained engineering sources | Choose **Screen editor** to create or open a project, edit screen items, global scripts and internal tags, then inspect and run the draft. [Desktop editor](docs/guide/screen-editor.md) · [CLI](docs/guide/screen-editor-cli.md) |
| A running TIA Portal V21.1 project | Use **Read from TIA Portal** to select a project and device. Direct imports require a reviewed plan, backup and approval in the desktop app. [Import and recovery](docs/guide/screen-editor.md#import-into-tia-portal) |

## Installation and updates

Deifinu 0.1.0 is unsigned. Check the Setup or portable ZIP against `SHA256SUMS.txt` from your trusted distribution and follow your organization's installation policy. Setup adds `deifinu-cli` to the current user's PATH. Portable settings stay under the extracted folder and PATH stays unchanged.

Fresh installations check GitHub for stable updates at startup. In **About and updates**, use **Check now**, then **Download**. Keep working until you are ready to save, disconnect from TIA and choose **Restart to update**. For an offline PC, use a trusted folder with both stable feed files and the full package. [Update options and removal](docs/guide/installation.md#update-deifinu)

If a restart was blocked while connected to TIA, confirm that the viewer says **Disconnected from TIA Portal**. Reopen **About and updates** and retry **Restart to update**. The earlier warning can remain visible until you retry. If the restart is still blocked, follow the [update troubleshooting steps](docs/guide/troubleshooting.md#an-update-does-not-apply).

Open **System check** → **Help** in the desktop app for the offline guide. The CLI's `deifinu-cli doctor` reports both desktop and optional live requirements. Missing live prerequisites can cause exit code `1` on a PC ready for offline use. [Troubleshooting](docs/guide/troubleshooting.md)

## Target devices

The editor targets WinCC Unified PC Runtime in TIA Portal V21.1. Live engineering uses a separate .NET Framework 4.8 worker and requires Openness permissions. TIA Portal can ask for approval again after a worker update.

| Evidence | Scope |
| --- | --- |
| Offline resource comparisons | Selected fields from archived compiles for Unified PC Runtime 21.0.1.0 and 21.1.0.0 and Unified Basic 21.0.1.0. |
| Live engineering | TIA Portal V21.1 attachment, selected reads and reviewed imports on test projects. |
| Simulation | Selected screen and script behavior compared with WinCC Unified V21.1 simulation. |

Full Runtime behavior on both PC targets and physical Unified Basic and Comfort panels remains unverified. Review the [known limitations](docs/known-limitations.md) for rendering, compiled bindings, tag quality and script timing.

## Simulate tags and scenarios

1. Open a bundle in either app and choose **Tags** beside **Objects**. Search by an exported tag name and expand structures or arrays to reach their members. Edit a value and the viewer updates the bound items. Use **Where used** to go to a screen item or faceplate that uses the tag.
2. Select an object to inspect its **Bindings**. The inspector shows the tag values, matching table row or default, and resulting property. Editable I/O fields can write values back to their simulated tags. Inspect the changes in **Write log**.
3. Use the **Scenario** picker to apply a saved set of values or choose **Reset to start values**. Choose **Save scenario**, give it a name and select **Download scenario**. To reuse the JSON file, put it in the bundle's `scenarios/` folder and reopen the bundle.

Use **Run** to exercise supported events. Review the code before allowing imported scripts. The [script guide](docs/guide/scripts.md) covers editing, diagnostics and simulated event inputs. Script permission is separate from TIA import approval.

A default script tag write becomes visible to cached reads when the current handler slice ends. Supported tag system functions flush pending writes immediately. Use `hmiWriteWait` or `hmiReadDirect` when the same slice needs the committed value. A synchronous loop that polls for a pending value can run until the script watchdog stops it.

## Work with your own export

The desktop and CLI use exported SIMATIC SD engineering sources. The matching Saved compile can supply additional resources for rendering. The editor keeps engineering changes in the retained sources. You can compare the exported result with the intended device before approving an import.

The [CLI editing example](docs/guide/screen-editor-cli.md#read-and-edit) assumes a screen named `Pumps` with a `Start` button whose text library includes `en-US`. Substitute your own names and screen hash. If the button stores its text directly, omit `language` from `setText`. Preview the edit with `--dry-run` before applying it.

### Inventory an existing VCI export

Run `deifinu-cli vci inventory "<workspace-folder>"` on an exported WinCC Unified SIMATIC SD workspace. Add `--json` for machine-readable counts and diagnostics. The command reads the export in place and runs without a TIA Portal connection.

Counts include all recognized packages. Device counts use the standard English workspace folder names. Other layouts retain their package paths and leave the device unassigned where the folder structure is ambiguous.

### Inspect screens offline

In the desktop app, pick an existing VCI export and select screens for a session. The selection includes resolved screen-window and pop-up targets, which you can deselect.

You can also write a bundle folder with `deifinu-cli vci bundle "<workspace-folder>" "<new-bundle-folder>" --screen "<screen-name>"`. Repeat `--screen` to select more screens, and use `--exclude` to omit an automatically selected dependency. For a ZIP bundle, pass `--zip` and a new file ending in `.deifinu`. The desktop app and Deifinu Web open both formats.

Select items in the render, object tree or **Problems** list to inspect their exported properties, effective values and provenance. The viewer can switch languages, show the original wireframe and highlight items using neutral fallbacks. Faceplates and screen windows keep their aspect ratio by default. **Stretch embedded screens** fills each container instead.

To compare a Runtime screenshot, capture the same screen at its configured resolution, open it in Deifinu and choose **Compare screenshot**. Adjust the opacity and X and Y offsets. **100%** shows one screen pixel per CSS pixel. The screenshot stays in memory in the current viewer.

### Resolve faceplates and export a bundle

To include compiled resources, choose the device's `IM/HMI/I/<device>/Saved` folder for the VCI workspace. The CLI accepts `--compiled "<Saved>"`. If Deifinu cannot verify an offline pairing and the two inputs agree on screen names, review both inputs and confirm the pairing separately. On the CLI, add `--confirm-unverified-compiled`. The bundle records the confirmation separately from the age of the compile.

A missing dependency used by your selected screens stops folder and ZIP export. In the desktop app, review the reported omissions before choosing a partial preview. If a selected compile moves or changes, select it again. To start a new export using only the VCI workspace, clear the compiled selection in the app or run the CLI with `--vci-only`.

Add `--json` to an offline or live `vci bundle` command for one machine-readable result on standard output. Progress and human-readable diagnostics go to standard error. Exit codes are `0` for success, `1` for an operation failure and `2` for a usage error.

Choose a local registry in the desktop app and [review the definitions and dependencies](docs/guide/troubleshooting.md#review-and-register-compiled-faceplates) in a Saved compile before registering them. Use `deifinu-cli faceplates inspect "<registry-folder>" "<Saved>" --json` to review them in the CLI. Run `deifinu-cli faceplates register "<registry-folder>" "<Saved>" --review "<token>"` with the token from that review to register the capture. A registry can keep more than one definition for the same type and version. Choose the intended content by its hash when those definitions conflict.

`deifinu-cli faceplates add "<registry-folder>" "<capture-folder>"` imports an existing capture with its per-type and per-version subfolders, definition JSON and graphics. Use `deifinu-cli faceplates list "<registry-folder>" --json` to inspect the registry, or `deifinu-cli faceplates select "<registry-folder>" "<contained-type>" "<content-hash>"` to choose a definition for a conflict. Pass `--registry "<registry-folder>"` when building the bundle.

The bundle includes the selected screen packages, resolved faceplate definitions and their available assets, and resource files for the selected HMI device. Its resource report shows which categories the VCI export supplies. Keep customer captures, registries, and generated bundles in ignored local storage.

---

## How it works

The [bundle format](schema/README.md) stores screen data and resources as files in a folder or archive. Both apps use a TypeScript and React renderer, tag simulator and editor. The desktop embeds that viewer in a WPF app with WebView2. The desktop and CLI ship with .NET 10. Only the worker loads TIA Portal Openness.

For implementation details, see the [architecture guide](docs/architecture.md). The [synthetic example](examples/render-demo.deifinu/) is also available as a folder for local development.

## Support and contributions

Bug reports and feature requests are welcome in [Issues](https://github.com/Czarnak/deifinu/issues/new/choose). Try to reproduce the problem with the built-in example. Keep customer projects, personal paths, screenshots and raw logs out of public reports.

In 0.1.0, **System check → Copy diagnostics** copies a short report locally. Review it in a text editor before pasting any part into an issue. For a suspected vulnerability, use the [security policy](SECURITY.md). See the [code of conduct](.github/CODE_OF_CONDUCT.md) for private reporting of abuse.

Pull requests are limited to maintainers and invited collaborators. See [Contributing](CONTRIBUTING.md) for the reporting, build and test instructions.

## License

MIT, see [`LICENSE`](LICENSE).

Parts of Deifinu are adapted from [tia-portal-mcp](https://github.com/Czarnak/tia-portal-mcp).
The [upstream MIT license](https://github.com/Czarnak/tia-portal-mcp/blob/main/LICENSE) credits Copyright (c) 2026 Łukasz Czarnacki.

---

## Disclaimer

Deifinu is an independent project. It is **not affiliated with, endorsed by, or supported by Siemens AG**. SIMATIC, WinCC and TIA Portal are trademarks of Siemens AG.

HMI screens operate real machinery. Screens designed or tested in Deifinu's browser simulation must be checked in the real WinCC Unified runtime, and against the real process, before commissioning. Always review changes Deifinu writes to a TIA Portal project.

---

_Created with Claude AI_
