# Deifinu

_Pronounced "day-ih-FEE-noo". It is "Unified" spelled backwards._

**A viewer, debugger and (later) designer for WinCC Unified screens.** Read screens and faceplates out of TIA Portal once, then render and debug them in the Deifinu desktop app or in a normal browser, without TIA Portal. Writing back into your TIA project comes later.

> **Offline viewer and tag simulator.** Deifinu renders screens, embedded faceplates, and screen windows from portable bundles. See [Known limitations](docs/known-limitations.md) for differences observed in WinCC Unified Runtime comparisons.

---

## Why

Engineering WinCC Unified HMIs in TIA Portal takes a lot of time:

- Every object has to be **created by hand**.
- Every property, tag binding and faceplate interface has to be **connected by hand**.
- **Every debug cycle** means compiling and restarting the simulated runtime, which takes minutes.

Deifinu brings screen inspection out of TIA Portal. Open a bundle to see your screens at their exported tag start values, then enter simulated values to see how the screens respond. Writing screens back to TIA Portal comes later.

---

## How it works

```
   Existing WinCC Unified V21.1 VCI export
        │
        ▼
   Offline reader ◄──────────── Faceplate registry (shared, reused across projects)
        │                              │
        ▼                              ▼
   ┌────────────────────────────────────────┐
   │  Bundle folder (JSON, optional .zip)   │
   │  - Openness names & types              │
   │  - lossless attribute storage          │
   │  - tag scenarios                       │
   └────────────────────────────────────────┘
        │
        ▼
   Renderer and tag simulator (TypeScript)
   - screens, embedded faceplates, screen windows
   - supported bindings update when tags change
   runs in: Deifinu desktop app (WPF + WebView2)  or  Deifinu Web (any browser)

   Later: Writer (C# Openness) ──► TIA Portal   (diff → create / update / delete → Validate())
```

**Core idea:** Deifinu **never translates HTML back into TIA**. What you see is only a rendering of a neutral JSON model. That model uses the TIA Portal Openness vocabulary (type names, property names, dynamization kinds, event types), and the model is what gets written back. Writing back is therefore a mechanical mapping, not a translation.

The full design is in [`docs/architecture.md`](docs/architecture.md).

### Why this is feasible

- **WinCC Unified Runtime is already a web application** (HTML5/SVG). Screen geometry in device-independent units (DIU) maps almost 1:1 to pixels.
- **Unified scripts are already JavaScript.** They run unchanged in the browser against a mock of the runtime API (`HMIRuntime`, `Screen`, `Faceplate`) and go back to TIA word for word. No script translation is needed.
- **WinCC Unified V21.1 VCI exports provide screen files** that Deifinu inspects offline, including group and layer data. The desktop app and CLI can also read screens, tag tables, and scripts from an attached project through Openness.
- **Faceplate type contents come from the HMI device's Saved compile.** Deifinu reads the RDF files directly and can capture definitions offline.
- **The TIA Portal V21 Openness object model for Unified is writable:** screens, screen items, faceplate instances, dynamizations and event handlers can all be created and set through the API. Its reflection support (`GetAttributeInfos()`) lets the model schema be generated instead of written by hand.

---

## Planned features

### First release (0.1)

- **Reader (TIA → bundle):** screens, faceplate types, HMI tags, global script modules, device profiles.
- **Faceplate registry:** several named registries in folders you choose. A faceplate type read once is reused by every project with a compatible device type.
- **Bundle format:** a plain folder of JSON files (optionally zipped) that holds everything needed to render and debug screens without TIA Portal.
- **Renderer:** basic shapes and widgets, faceplates as components, mock `HMIRuntime` and `Faceplate` APIs.
- **Tag simulator:** set any HMI tag value by hand; save and switch between named **scenarios** (e.g. "motor faulted", "all OK").
- **Deifinu desktop app** (Windows) and **Deifinu Web**, a static browser viewer for opening local bundles.

### After 0.1

- **Writer (model → TIA):** create new screens, or overwrite whole screens managed by Deifinu. `Validate()` checks the result before anything is committed. Known limitation: objects created inside an Openness transaction get no layer, which crashes the V21 Update 3 editor, so the writer never uses transactions. Written objects land on `Layer_0` and object groups are flattened.
- **Editor:** a drag-and-drop canvas to place faceplate instances and basic items and bind faceplate interface properties to tags.
- **Data-driven generation** (e.g. from Excel): IO overview screens with addresses and tag names, multilingual where needed.
- **Two-way sync:** bring changes made in TIA back into the model, with merge and conflict detection against the last-sync snapshot.
- **Live data** from PLCSIM Advanced or a real PLC via OPC UA, including mapping the PLC-name prefixes that HMI tags carry in multi-PLC projects.
- **AI agent tooling:** agents generate screens as JSON against the schema and check the rendered result visually.

### Out of scope (for now)

- Pixel-exact visual fidelity with the real runtime.
- Full emulation of complex controls (alarm, trend and parameter controls). These are shown as placeholders and tested in the real simulation.

---

## Target devices

| Target                         | Status  |
| ------------------------------ | ------- |
| WinCC Unified PC Runtime       | Planned |
| SIMATIC Unified Comfort Panels | Planned |
| SIMATIC Unified Basic Panels   | Planned |

Devices differ in supported item types, controls and properties. Deifinu handles this with **device profiles**: one schema per device type, generated by reflection from TIA Portal. The editor offers only what the target device supports.

The engineering target is **TIA Portal V21.1**.

---

## Faceplates

Faceplate libraries are large and keep growing, so faceplates are **translated automatically**:

- Faceplate type contents are **decoded from the compiled runtime files** of an HMI device (Openness does not export them). The faceplate library itself is assumed to exist in your TIA project; Deifinu only reads it and never writes faceplate types.
- Each faceplate type becomes a **component**, keyed by name + version. Instances in TIA reference an exact version through `ContainedType`, in the format `V<version>\<TypeName>` (e.g. `V1.0.2\Motor`).
- Decoded types are stored in a **faceplate registry** so they are read once and reused across projects with compatible device types. If two types share a name and version but differ in content, both are kept and the conflict is flagged.
- The faceplate **interface** becomes the component's inputs. The type's tag interface and property interface decide whether an instance value is a tag name or a constant.
- Dynamizations inside the faceplate are bound to its interface properties.
- **Nested faceplates** are resolved recursively.
- Faceplate **scripts run unchanged** against the mock `Faceplate` API.

An **API usage inventory** parses every script in the library and lists which runtime API calls are used. It decides what the mock runtime implements first, and reports when a new faceplate uses an API the mock does not support yet. Unsupported calls **throw loudly**; they never silently "work".

A default script tag write becomes visible to cached reads when the current handler slice ends. Supported tag system functions flush pending writes immediately. Use `hmiWriteWait` or `hmiReadDirect` when the same slice needs the committed value. A synchronous loop that polls for a pending value can run until the script watchdog stops it.

---

## Simulate tags and scenarios

1. Open a bundle in either app and choose **Tags** beside **Objects**. Search by an exported tag name and expand structures or arrays to reach their members. Edit a value and the viewer updates the bound items. Use **Where used** to go to a screen item or faceplate that uses the tag.
2. Select an object to inspect its **Bindings**. The inspector shows the tag values, matching table row or default, and resulting property. Editable I/O fields can write values back to their simulated tags. Recent writes appear below **Problems**.
3. Use the **Scenario** picker to apply a saved set of values or reset to the exported start values. Saving a scenario downloads JSON. To reuse it, put the file in the bundle's `scenarios/` folder and reopen the bundle.

Try **All OK** and **Faulted** on the **Dynamics** screen in the [synthetic render example](examples/render-demo.deifinu/). Pause flashing from the viewer toolbar at any time. When the system requests reduced motion, flashing items stay still and show an indicator. Event scripts remain available for inspection and run in the upcoming script milestone.

---

## Design principles

1. **The model is the source of truth for the pipeline; HTML is only a view of it.**
2. **Openness vocabulary** throughout the model.
3. **Schema generated by reflection**, not written by hand.
4. **Lossless model:** every attribute read from TIA is kept, even ones the renderer ignores, so writing back never resets properties by accident.
5. **Scripts are kept word for word** in both directions.
6. **Fail loudly** on runtime APIs the mock does not implement.
7. **Diff-based writing:** only what changed is written to TIA.
8. **Validation gates:** `Validate()` after every write. The TIA project is saved only when explicitly requested.

---

## Tech stack

| Part                                          | Technology                                                    |
| --------------------------------------------- | ------------------------------------------------------------- |
| Reader / writer worker                        | C# on .NET Framework 4.8 (x64), TIA Portal Openness V21.1     |
| Desktop app and CLI                           | C# on .NET 10: WPF + WebView2 app, `deifinu-cli` console tool |
| Renderer, mock runtime, tag simulator, editor | TypeScript, React, Vite                                       |
| Bundle and data contracts                     | JSON + JSON Schema (draft 2020-12)                            |

No Python in the shipped product.

### Requirements

- **Viewing and debugging:** the Deifinu desktop app on Windows 10/11 x64, or Deifinu Web in Chromium and Firefox. No TIA Portal needed. The site suite also checks the WebKit engine. Safari verification is pending.
- **Offline ingestion and export:** the desktop app or CLI on Windows and an existing WinCC Unified VCI export. Add a Saved compile to include compiled graphics, resource lists and faceplates. A local registry can supply previously captured definitions.
- **Live engineering:** the worker targets the V21.1 Openness assemblies in `PublicAPI\V21.1\net48`. Live acquisition and writing are separate from the offline workflow.

`deifinu-cli doctor` (and the System check panel in the desktop app) checks these requirements and tells you how to fix what is missing.

The desktop app uses Microsoft Defender SmartScreen in WebView2. SmartScreen collects information about site and download activity and sends it to Microsoft for reputation checks. [Microsoft Privacy Statement](https://aka.ms/privacy) · [SmartScreen privacy details](https://learn.microsoft.com/en-us/legal/microsoft-edge/privacy#smartscreen)

### Inventory an existing VCI export

Run `deifinu-cli vci inventory "<workspace-folder>"` on an exported WinCC Unified SIMATIC SD workspace. Add `--json` for machine-readable counts and diagnostics. The command reads the export in place and runs without a TIA Portal connection.

Counts include all recognized packages. Device counts use the standard English workspace folder names. Other layouts retain their package paths and leave the device unassigned where the folder structure is ambiguous.

### Inspect screens offline

In the desktop app, pick an existing VCI export and select screens for a session. The selection includes resolved screen-window and pop-up targets, which you can deselect.

You can also write a bundle folder with `deifinu-cli vci bundle "<workspace-folder>" "<new-bundle-folder>" --screen "<screen-name>"`. Repeat `--screen` to select more screens, and use `--exclude` to omit an automatically selected dependency. For a ZIP bundle, pass `--zip` and a new file ending in `.deifinu`. The desktop app and Deifinu Web open both formats.

Open [the synthetic render example](examples/render-demo.deifinu/) to try the viewer. Select items in the render, object tree, or Problems list to inspect their exported properties, effective values, and provenance. The viewer can switch languages, show the original wireframe, and highlight items using neutral fallbacks. Faceplates and screen windows keep their aspect ratio by default. **Stretch embedded screens** fills each container instead.

For comparison with TIA Portal V21.0, capture a screen at its configured resolution, open the matching screen in Deifinu, and choose **Compare screenshot**. Adjust the opacity and X and Y offsets. **100%** shows one screen pixel per CSS pixel. The screenshot stays in memory in the current viewer.

### Resolve faceplates and export a bundle

To include compiled resources, choose the device's `IM/HMI/I/<device>/Saved` folder for the VCI workspace. The CLI accepts `--compiled "<Saved>"`. If Deifinu cannot verify an offline pairing and the two inputs agree on screen names, review both inputs and confirm the pairing separately. On the CLI, add `--confirm-unverified-compiled`. The bundle records the confirmation separately from the age of the compile.

A missing dependency used by your selected screens stops folder and ZIP export. In the desktop app, review the reported omissions before choosing a partial preview. If a selected compile moves or changes, select it again. To start a new export using only the VCI workspace, clear the compiled selection in the app or run the CLI with `--vci-only`.

Add `--json` to an offline or live `vci bundle` command for one machine-readable result on standard output. Progress and human-readable diagnostics go to standard error. Exit codes are `0` for success, `1` for an operation failure and `2` for a usage error.

Choose a local registry in the desktop app and review the definitions and dependencies in a Saved compile before registering them. Use `deifinu-cli faceplates inspect "<registry-folder>" "<Saved>"` to review them in the CLI. Run `faceplates register "<registry-folder>" "<Saved>" --review <token>` with the token from that review to register the capture. A registry can keep more than one definition for the same type and version. Choose the intended content by its hash when those definitions conflict.

`deifinu-cli faceplates add "<registry-folder>" "<capture-folder>"` imports an existing capture with its per-type and per-version subfolders, definition JSON and graphics. Use `faceplates list "<registry-folder>" --json` to inspect the registry, or `faceplates select "<registry-folder>" "<contained-type>" "<content-hash>"` to choose a definition for a conflict. Pass `--registry "<registry-folder>"` when building the bundle.

The bundle includes the selected screen packages, resolved faceplate definitions and their available assets, and resource files for the selected HMI device. Its resource report shows which categories the VCI export supplies. Keep customer captures, registries, and generated bundles in ignored local storage.

---

## Roadmap

- **M0 – Foundations** _(complete)_. Repository skeleton, .NET worker, desktop app, CLI, web UI shell, bundle schema v0, and CI.
- **M1 – Reader, registry and bundle** _(offline delivery complete)_. Read existing VCI exports, resolve exact faceplate versions from local captures, and create portable bundles.
- **M2 – Static renderer** _(offline delivery complete)_. Draw screens and faceplates at rest and compare them with local screenshots.
- **M3 – Dynamizations and tag simulator** _(complete for the tested scope)_. Tag-driven properties, scenarios, and live binding inspection.
- **M4 – Script runner** _(complete for the tested scope)_. Run Unified scripts against the mock runtime API.
- **M5 – Release 0.1.** The project stays private until the maintainer decides to publish it.
- **Later:** writer back to TIA, drag-and-drop editor, data-driven generators, two-way sync, live data via OPC UA.

Live V21.1 checks have covered attachment, selected-screen export, and the desktop read flow on qualified fixtures. To include compiled resources with a live read, select the attached device's `Saved` folder in the app or pass `--compiled <Saved>` to `vci bundle --live`. Measured Basic and Comfort panel defaults are shown in the inspector alongside neutral fallbacks.

---

## Open questions

- **Graphics and dynamic SVGs** used in faceplates and screens: how to export them.
- **Scripting on Unified Basic Panels:** what is supported.

### Resolved

- **Offline screen acquisition** uses existing WinCC Unified V21.1 VCI exports.
- **Faceplate type contents:** captured offline from the HMI device's Saved compile.
- **Editor scope:** the first release is a viewer and debugger; the drag-and-drop editor comes after 0.1.

The design write-up is in [`docs/architecture.md`](docs/architecture.md).

---

## Contributing

Not open for outside contributions yet. Build, test and repository rules are in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

MIT, see [`LICENSE`](LICENSE).

---

## Disclaimer

Deifinu is an independent project. It is **not affiliated with, endorsed by, or supported by Siemens AG**. SIMATIC, WinCC and TIA Portal are trademarks of Siemens AG.

HMI screens operate real machinery. Screens designed or tested in Deifinu's browser simulation must be checked in the real WinCC Unified runtime, and against the real process, before commissioning. Always review changes Deifinu writes to a TIA Portal project.

---

_Created with Claude AI_
