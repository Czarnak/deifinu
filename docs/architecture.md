# Deifinu architecture

This document describes Deifinu's components, data flows, and contracts. It is the companion to the
[README](../README.md). Offline workflows use bundles, exported VCI sources and compiled resources.
Live engineering checks cover attachment, selected reads and reviewed imports in TIA Portal V21.1.
See the [known limitations](known-limitations.md) for the scope of simulation and device verification.

All names in examples (`Demo.Motor1.Running`, `Motor`, `V1.0.2`) are synthetic.

## Native Rust migration

Native rendering records the subtree range of each placement in paint order.
A translucent container composites its complete subtree before applying opacity.
The script host checks popup targets against mounted window paths on the same
device, resolves relative names within the active branch and pauses covered
workers by default. An ordered navigation batch is checked on a provisional
stack before the desktop runs lifecycle handlers. Sibling selection requires
a shared opening invocation and parent. Closing a sibling retires its session
and callbacks. Script language changes require one matching bundle culture.

The desktop and CLI share a bounded diagnostic [scene model](../rust/src/render/model.rs).
The [web comparison](../web/test/nativeScene.ts) exercises the built-in screens
and scenarios, including placement order, visibility, group-relative geometry,
operability, selected bindings and localized resources. It does not evaluate
font rasterization or start project scripts. Local settings can hold the theme
and an explicitly saved script advice profile. The [rule catalogue](../rust/src/desktop/script_edit/rules.json)
is checked against the web reference. Filtering never suppresses syntax
errors or mandatory project validation. The editor follows supported
same-device imports to identify unapplied dependencies. Only applied module
sources contribute to completion and signature lookup. A definition preview can
also show a kept draft after checking the exact module path and both retained
file versions. The preview cannot apply or run that code. Conditional property
diagnostics inspect possible return branches without evaluating the condition.
Support diagnostics contain only the version and local
platform, editor and optional worker checks.

The [reference overlay](../rust/src/desktop/reference.rs) uses a separate
texture clipped to the inspected screen. It is never a scene item, script
target or export input. Scroll position accounts for the centered canvas
when zooming past the viewport size. [Raster comparisons](../rust/tests/browser_snapshots.rs)
sample flat neighborhoods in four existing Playwright snapshots to check
native fills independently of glyph shapes and edge antialiasing. A fifth
snapshot compares stroke coverage on straight shafts and arrowheads.

The [editable archive reader](../rust/src/editor/bundle/archive.rs) stages
a validated snapshot under the destination parent. It checks retained
sources and metadata, reopens the staged project and publishes into a new
folder. It preserves the original editing baseline. Changing the type of a
single editable faceplate uses the existing typed property operation and a
captured definition. The user reviews compatibility of existing assignments.

The [structured assignment check](../rust/src/editor/structures.rs) compares
a pinned declaration with a unique, same-device internal structure. It rejects
incomplete or unsupported members. The operation changes a retained source
assignment and confers no runtime write capabilities.

The native simulator and CLI select tag declarations by the screen device.
The bounded tag inventory indexes dotted structure members and bracketed array
indices. Duplicate paths are unavailable. The desktop stores explicit inputs
separately from transient script output for each device. Operator edits use
the declared type. Worker reports and bound I/O retain independent checks.

A [record view](../rust/src/desktop/scripts/scope/records.rs) can combine
available scalar leaves into a detached script value. The index allows 12
levels, 256 nodes per record and 1 MiB of relationships. Changes notify the
captured ancestor chain. Protected, partial and ambiguous structures provide
no record access. No record can grant a new write. The host also checks the
per-item capabilities of named groups. A geometry-free group has no focus
target. Its property changes affect only the addressed placement.

The [Rust workspace](../rust/README.md) adds two entry points to the same library.
`rust/src/desktop` owns the native egui interface and `rust/src/cli` owns command parsing
and automation output. Both use the following modules.

- `vci`, `projection` and `registry` turn retained SIMATIC SD sources and selected
  faceplate definitions into portable bundles. The native [RDF reader](../rust/src/rdf/compiled.rs)
  pairs a single-device folder export with an explicitly confirmed compile.
  It fingerprints the inputs and rechecks them before publication. List aliases
  respect excluded graphics. Nested faceplates use exact versioned names and
  registry pins. Decoded packages pass through the same review and registry
  lock as directory captures. A review binds the inputs, selection, destination
  and registry revision. For a live capture, the [native matcher](../rust/src/rdf/live.rs)
  checks the attached project and HMI software against one Saved device.
- `bundle` validates the portable files against the repository schemas. `render` evaluates
  supported bindings and draws both the desktop preview and CLI PNGs.
- `editor` and `batch` manage source versions, diagnostics, baseline comparisons, recoverable
  saves and undo. Both entry points call the same Rust `edits` module in memory.
- `edits` validates operations before publishing a batch. It reads ordered mappings
  with the bounded SIMATIC SD parser, patches source ranges from Tree-sitter and
  reparses the result to check values and order. The JavaScript grammar supports
  reference checks, script refactoring and import comparisons without running project
  code. The [editor contract tests](../web/test/nativeEditor.contract.test.ts) compare
  the item catalogue and representative edit results with the browser editor.
- `worker` verifies the original worker file set against the embedded lock and communicates
  over its existing NDJSON protocol. Native live operations on Windows x64 are
  read-only. Direct import approval remains in the existing Windows desktop.

A native [capture](../rust/src/worker/capture.rs) checks the selected process,
project, device and software on a fresh attachment. It uses one worker for
attach, whole-device export and confirmed detach. A cancelled request sends
the protocol cancellation message and cannot install a late capture. The
desktop checks every temporary file against the worker manifest and builds
the VCI snapshot from those same bytes. It checks screen names, groups and
source paths against the inventory and drops the worker before cleanup.

By default the native reader fingerprints the engineering file, candidate
catalogs and manifests, and selected Saved inputs before exporting. A unique
software name in the worker inventory and compile manifests, an exact project
name and an overlapping screen name are required. The panel VCI path can
contain just the station name. Software identity comes from the worker.
A missing or ambiguous match leaves a VCI-only capture with a diagnostic.
A matched compile has verified identity and unverified freshness. Changes
detected after export, during bundle construction or at publication stop the
operation. The reader never scans the engineering project as a VCI workspace.

An [offline comparison](../rust/src/editor/readiness.rs) checks the saved
project under its review lock, then compares each screen and four companions
with the recorded baseline and the chosen VCI snapshot. It preserves absent
files as a distinct state. This advisory report has no approval token, import
payload or write path. Both workflows still need live TIA Portal validation.

A separate [manual handoff](../rust/src/editor/handoff.rs) uses a fresh
folder export and a saved editor project. It checks package identity, captured
baselines and tag merge eligibility. Explicit per-item decisions and a
freshness acknowledgement are local to the desktop review. Publication
rechecks both input revisions and moves a complete staged folder to a new
destination. The retained review checks the plan and all package bytes again
before comparing a separate readback export. Neither the CLI nor the worker
consumes the native plan as approval.

The native [project workspace](../rust/src/desktop/workspace.rs) stages checked
batches against a versioned snapshot. The editor combines changes by path and
drops writes that return a file to its saved content. The preview, project checks,
baseline comparison and script catalog all use this staged view. A reviewed save
verifies the recovery copy and original file versions under the journal lock.
It publishes one transaction with one saved undo step. ZIP export checks the
displayed bytes and includes the declared bundle graph, metadata and originals.

The desktop stores applied requests and the base and target revisions in
`.editor/native-draft.json`. It compares the previous copy before replacing or
removing it. Recovery requires user review, revalidates the operations through
the batch editor and checks the resulting revision before installing the preview.
Undo data, script permissions and runtime overlays stay out of the recovery file.

The [reference browser](../rust/src/desktop/usages.rs) indexes the open
document, including applied draft changes. The [external change review](../rust/src/desktop/workspace/refresh.rs)
compares the open draft's saved file versions with disk. It replays checked
operations on the reviewed revision only. Every intermediate write must avoid
external changes and final pending bytes must match the original draft exactly.
For supported overlapping screen edits, the [object comparison](../rust/src/desktop/disk/objects.rs)
checks the saved hash against the earliest undo bytes and compares ordered
layers, types, names, faceplate references and group parents. A child of one
unchanged group can be compared independently. Sibling order is recorded
separately so a disk-only reorder survives replay. The editor verifies the
entire result against that order and the chosen object versions before
updating recovery. The journal lock protects both the saved revision and
recovery copy comparison.

The [disk review](../rust/src/desktop/disk.rs) uses metadata hints to prompt
for a version check. It requires a reviewed choice to drop conflicting batches.
Screen companions and all files in one operation batch stay together. Replayed
writes must match the independent draft changes byte for byte.

The optional [native link](../rust/src/link.rs) binds to IPv4 loopback for one
project and one desktop session. HMAC-SHA256 covers fresh challenges, the
project identity, port, direction and message. Requests are authenticated
before JSON parsing. The desktop validates the saved and recovery versions
before and after planning, and stages through the normal editor. The listener
cannot save a project, approve scripts or access the Openness worker.

[Registry reviews](../rust/src/registry/review.rs) keep capture contents and
variant choices separate from [project embedding](../rust/src/editor/embed.rs).
A clean project can receive a reviewed graph of definitions and graphics with
pinned identities. Only the embedding path and its checked undo can add or
remove those files. Ordinary batch edits and recovery records cannot supply
asset writes. Existing embedded variants stay pinned.

The [script editor](../rust/src/desktop/script_edit.rs) uses Tree-sitter for
local syntax feedback and project data for device-scoped suggestions. It
does not run scripts. The batch editor still validates submitted operations.
The renderer evaluates [expressions](../rust/src/render/expression.rs) with a
bounded grammar and typed operands, independently of the JavaScript worker.
Unsupported references leave the static property in place.

The [operator controls](../rust/src/desktop/scripts/operator.rs) share the scene's
hit testing and inverse transforms. Operate creates no script worker. Switches,
checkboxes and sliders without bindings update per-placement overlays. Direct
tag input checks the mounted route, authorization, declaration, original value
and type before accepting a write. The worker receives events only in an
approved run. Locale and radix conversion are shared by the renderer and input
editor, with whole-number formatting kept exact for wide integer tags.

Script execution lives only in [desktop/scripts](../rust/src/desktop/scripts/mod.rs).
The desktop opens bundles in Inspect and editable projects in Edit, with scripts off in both modes. It catalogs declared modules and bindings, rejects
ambiguous owners and limits imports to in-memory modules from the same device.
The review dialog shows the source and a SHA-256 fingerprint. The desktop recomputes
the fingerprint before starting a run. It stores no standing permission. The digest
detects changes to the reviewed catalog and provides no evidence of authorship.

A separate [API inventory](../rust/src/desktop/scripts/inventory.rs) scans
the reviewed source snapshot without starting a script worker. It resolves
known lexical aliases and reports module initialization and function usage.
Input and traversal limits keep the scan bounded. Links are available only in
Inspect. The export excludes script bodies and user-defined names.

Each top-level screen runs in a disposable desktop child process. The child receives
bounded frames over anonymous pipes. It has a cleared environment, no project handle
and no Siemens transport. QuickJS exposes a small simulated Unified API without
host file, network, process or native module callbacks. Each entry module runs
in a separate runtime per screen or faceplate placement. The desktop checks replies against
the invocation's item and tag snapshot, the current device and declared types.
It drops stale writes, keeps scenario inputs separate and applies item changes
to a temporary projection. A rejected reply discards the worker and its timers.

The [scene](../rust/src/render/scene.rs) supplies paint order, clip boundaries
and transforms to the rasterizer, inspector and pointer handler. An address
combines an item ID with the ordered container IDs and target paths from the
root. Repeated windows can share a source and device tags while retaining their
own properties, focus targets, timers and script state. Window navigation checks
the owning device, refuses ambiguous or recursive targets and unloads descendants
before their parent. Retiring a window discards pending effects for its old
placement. A route can contain up to eight windows and faceplates in total.

Compiled items use element IDs and verified child references. A declared
interface can link a local tag to a parent input or device tag. Events cross
one placement boundary per validated handler. Private tag inputs in scenarios
include SHA-256 hashes of the original screen projections and definitions.
The desktop validates all placements before applying any login or tag inputs.
It saves the explicit inputs separately from temporary script changes.

[Modal popups](../rust/src/desktop/scripts/popups.rs) retain up to four paused
callers. Opening suspends the original session only after a reply passes
validation. Closing unloads the active popup and resumes its caller without
another Loaded event. The desktop rechecks watched values and keeps failure
and interruption limits for the whole run. Inspect drops all suspended workers.
Each active or paused surface can retain its own worker and texture.

An opt-in window selector can activate another popup or the main screen after
pending operations finish. When the separate [background scheduling option](../rust/src/desktop/scripts/popups/schedule.rs)
is enabled, the UI services inactive sessions in turn. Only one call can be
in flight. The host revalidates the owning surface, handler and item placement
before applying a reply. All sessions share queue, binding and timer limits.
Navigation and other changes to the active UI stay with the foreground session.

Each call has a two-second parent watchdog in addition to the interpreter interrupt.
Each runtime has a 32 MiB heap limit and a 256 KiB stack limit. The worker budgets
128 MiB across retained module sources and QuickJS allocations. This budget excludes
other process memory. On Linux x86-64, AArch64 and RISC-V 64 the worker requires a
seccomp allowlist before loading scripts. Other platforms rely on process separation
and the JS capability limits without that OS filter. Only run reviewed, trusted code.

The following sections describe the existing Windows and browser architecture, including
workflows that still need to migrate.

## Goals and audience

- **PLC programmers** can inspect, simulate and edit projects in the desktop app. The CLI supports automation and diagnostics.
- A capture can be reopened and simulated offline without reconnecting to TIA Portal. Read the project again to pick up engineering changes.
- The Windows desktop app and Deifinu Web share the viewer and editor. Live engineering requires the Windows host.

## Components and data flow

```mermaid
flowchart LR
    subgraph Windows["Windows machine with optional TIA Portal V21.1"]
        TIA["TIA Portal V21.1<br/>(Openness API)"]
        VCI["Existing WinCC Unified VCI export"]
        Capture["Existing decoded faceplate captures"]
        Worker["Deifinu.Worker<br/>net48 x64, NDJSON over stdio"]
        Core["Deifinu.Core<br/>worker client, doctor checks"]
        App["Deifinu desktop app<br/>WPF + WebView2"]
        Cli["deifinu-cli<br/>doctor, worker ping, list-portals"]
    end

    subgraph Data["Portable data (plain folders)"]
        Bundle["Bundle folder<br/>bundle.json, screens, scenarios<br/>(optional .zip)"]
        Registry["Faceplate registries<br/>(user-chosen folders)"]
    end

    subgraph UI["TypeScript UI (same code in both hosts)"]
        Web["Renderer + debugger<br/>React, Vite"]
    end

    TIA -. "Openness" .-> Worker
    VCI --> Core
    Capture --> Core
    Worker <-- "stdio NDJSON" --> Core
    Core --> App
    Core --> Cli
    Core --> Bundle
    Core --> Registry
    App -- "WebView2 messages" --> Web
    Bundle -- "opened from a folder or zip" --> Web
    Registry --> Web
```

| Component                     | Technology                  | Responsibility                                                                                       |
| ----------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Deifinu.Contracts`           | C#, netstandard2.0          | Worker protocol types, shared by worker and host. Holds no app messages.                             |
| `Deifinu.Worker`              | C#, .NET Framework 4.8, x64 | The only process that loads Siemens Openness assemblies. Talks NDJSON over stdio.                    |
| `Deifinu.Core`                | C#, .NET 10 (Windows)       | Starts and talks to the worker; runs the doctor checks; defines the messages between app and UI.     |
| `Deifinu.App` (`Deifinu.exe`) | C#, .NET 10, WPF + WebView2 | Desktop host: serves the UI from a local folder and answers host requests.                           |
| `Deifinu.Cli` (`deifinu-cli`) | C#, .NET 10                 | Command-line access to the same features for support and automation.                                 |
| `web/`                        | TypeScript, React, Vite     | Renderer, simulator and debugger UI. Builds to a static folder.                                      |
| `schema/`                     | JSON Schema draft 2020-12   | Single source of truth for the bundle format; TypeScript types and validators are generated from it. |

The Openness worker targets the V21.1 API on .NET Framework 4.8. The app and CLI use .NET 10. Worker isolation
keeps Siemens assemblies out of the host process and lets the host survive a crash or hang inside Openness.

## Worker protocol

Host and worker exchange **one JSON object per line** (NDJSON), UTF-8, camelCase, over the worker's stdin and stdout.

- Request: `{"id":"<string>","method":"<string>","params":{...}|null}`
- Success: `{"id":"<string>","ok":true,"result":{...}}`
- Failure: `{"id":"<string>","ok":false,"error":{"code":"<string>","message":"<string>"}}`
- Progress (worker to host, any number before the response): `{"id":"<string>","progress":{"done":3,"total":10|null,"message":"<string>"|null}}`
- Cancel (host to worker, a notification without an id of its own): `{"method":"cancel","params":{"id":"<request id>"}}`.
  The worker stops the running request at its next cancellation check and answers it with the error code `cancelled`.
  A cancel for a request that is not running is ignored.
- `protocolVersion`: `"0.2"`.
- Error codes are snake_case strings: `unknown_method`, `invalid_request`, `openness_unavailable`, `cancelled`,
  `internal_error`. A method may add its own codes.

The worker handles one request at a time, in order, on its main thread; a reader thread only receives lines, so a
cancel reaches a running request. The host sets a timeout per request (30 s by default; exports pass a longer one).
When the timeout passes or the caller cancels, the host sends a cancel and waits up to 5 s for the answer
(`CancelGrace`). A worker that answers keeps running, with any attached TIA session; one that does not is ended and the
next request starts a new worker.

Large results never travel over stdio. The host creates an empty work folder and passes its absolute path as the
`workFolder` parameter; the worker writes files only there and returns a manifest:
`{"files":[{"path":"Screens/Main.yml","bytes":123,"sha256":"..."}]}` with forward-slash paths relative to the folder.
The host checks the manifest against the folder (sizes, hashes, no unlisted files, no paths that leave the folder).

The worker supports these checks before attachment.

| Method        | Result                                                      | Notes                                                                                                                 |
| ------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `ping`        | `{"protocolVersion","workerVersion","framework","is64Bit"}` | Never loads Siemens assemblies, so it works without TIA Portal.                                                       |
| `listPortals` | `{"portals":[{"processId","projectPath"\|null,"mode"}]}`    | Uses `TiaPortal.GetProcesses()`. Never attaches, and never disposes process handles (disposing can close TIA Portal). |

The following methods handle live attachment and reads.

- `session.attach` takes `{"processId","projectPath"}` and returns
  `{"processId","projectPath","isModified","devices":[{"deviceName","softwareName","typeIdentifier","screenCount"}],"warnings"}`.
  It attaches read-only to a TIA Portal with a user interface that shows exactly that project, keeps the attachment for
  later live requests and lists every WinCC Unified device. It never opens, switches, saves or closes a project.
- Its codes: `target_not_found` (no such process, no user interface, or another project open), `project_not_visible`
  (TIA Portal shows the project but gives Openness an empty project list, as when the project uses products that are
  not installed), `openness_access_denied`, `session_lost` and `not_attached`.
- `hmi.export` takes `{"processId","projectPath","device","screens","allScreens","tags","scripts","workFolder"}`
  and returns
  `{"deviceName","softwareName","devicePath","availableScreens":[{"name","group"}],"exportedScreens":[{"name","path"}],"notFound","isModified","warnings","manifest"}`.
  `device` is a Unified device name or its HMI software name. The worker writes the chosen
  screens, the tag tables and the global scripts into the empty work folder with the read-only Openness `Export`
  methods, laid out like the TIA Portal UI's VCI export (`<device>/Screens/<group>/...`, `<device>/HMI tags/...`,
  `<device>/Scripts/...`; a PC station adds its HMI software folder). Openness writes tag tables without the
  `TagTables:` wrapper of the VCI export; the worker restores it, so both exports are byte-identical. Unknown screen
  names come back in `notFound`; an unknown device is `target_not_found`.
- The host (`LiveVciExport`) requests dependencies referenced by exported screens and validates each reported screen
  against its main VCI file. Missing dependencies produce warnings. A missing explicitly selected root rejects the
  read. A whole-device read can keep its confirmed screens and fails if there are none. Retained VCI output is staged
  beside the destination and published after validation. `deifinu-cli vci bundle --live` builds from this workspace.

Siemens assemblies are resolved at run time from the local TIA Portal installation by an assembly resolver. They
are never copied into the repository or the product.

## Host and UI bridge

In the desktop app the UI talks to the host through WebView2 web messages, using the same envelope as the worker
protocol: request `{id, method, params}`, response `{id, ok, result | error}`. The UI side lives in
`web/src/transport`:

- `HostTransport` is the interface `{ mode: "desktop" | "web"; request<T>(method, params?) }`.
- `WebView2Transport` posts messages, correlates responses by `id` and times out after 10 seconds. The
  `onProgress` option of a request receives the host's `{id, progress}` messages for it.
- `WebOnlyTransport` is used in Deifinu Web; host methods fail with a clear message.
- `createTransport()` picks one based on whether `window.chrome.webview` exists.

Shared `host.*` method names, result types, app error codes and the bridge version live in `Deifinu.Core/HostMessages`.
A few names that only one class needs stay in `Deifinu.App`. None of them are in `Deifinu.Contracts`, which ships with the
worker, so a new app message never changes the worker's files.

`host.info` returns `{appVersion, protocolVersion, mode: "desktop"}`. `host.doctor` returns
`{checks: [{id, title, status: "pass" | "warn" | "fail", detail, fix | null}]}`.

The desktop host reads the initial theme when the viewer is ready. Later changes arrive through `host.viewer.theme`
with `{ theme: "light" | "dark" }`. The native footer and dialogs follow that palette, with Windows contrast colors
taking precedence when enabled.

**Read from TIA Portal** uses the same worker as the CLI.

- `host.tia.listPortals` returns the worker's `{portals}`.
- `host.tia.attach` takes `{processId}`, attaches to the project open there, and returns the `session.attach` result.
- `host.tia.listScreens` takes `{device}` and returns `{screens: [{name, group}]}` of the attached project.
- `host.tia.read` takes `{device, screens, allScreens}`. The host opens the validated export as its current VCI
  workspace. The result gives `workspace`, `compiledFolder`, `selected`, `deviceName`, `softwareName`,
  `exportedScreens`, `confirmedRoots`, `missingRoots`, `missingDependencies`, and `warnings`. `selected` holds the
  paths of the confirmed root screens. A new live workspace starts with compiled resources off.
- `host.tia.cancelRead` takes `{requestId}` and returns `{cancelled}`. It addresses one active read by the ID in
  its request envelope. A delayed cancellation cannot stop the next read.
- `host.tia.compile` takes `{device, save}` and returns the `hmi.compile` result of the attached project (state,
  counts, messages, `saved`, `notSavedReason`), including a compile with errors. It keeps the worker's error codes,
  `project_modified` among them. A running compile cannot be cancelled, and no read runs beside it. The Read from
  TIA Portal panel offers it as "Compile device…" after a confirmation. The "Save the project after compiling"
  choice starts off and is remembered in the WebView's `localStorage`. After a save, the panel reads the current
  workspace's screens again when that workspace is the live read of the compiled device.
- `host.tia.resultDisplayed` takes the compile's `{requestId}` after React renders its outcome. The desktop
  returns `{confirmed}` for the pending reply only. A shared lock orders dispatch against close and restart.
  Until display is confirmed, the host refuses close, restart and navigation. If posting fails or the viewer
  does not acknowledge the result within 30 seconds of posting, a native warning reports the save status.
  This delivery deadline never limits execution in TIA Portal. Direct import reports its result in the
  native review dialog while the host still holds the reservation.
- While a read or compile runs, the host posts progress messages for its request id, in the worker protocol's form
  `{id, progress: {done, total, message}}`. They all arrive before the response.
- The UI never passes a path: the project comes from the attach, and the workspace folder from the host.
- Attach, read and desktop workspace mutations share an operation lease. Conflicting operations return
  `workspace-busy`. An existing viewer can read its current files until a successful operation replaces its session.

The desktop app serves the UI from the virtual host `https://app.deifinu.local/`, mapped to the `wwwroot` folder next
to `Deifinu.exe`. If the UI has not been built, the window shows a plain message instead.

## Bundle format

A bundle is a **plain folder** (optionally zipped for sharing) that holds everything needed to render and debug a
set of screens without TIA Portal. Its manifest is `bundle.json`:

```json
{
    "schemaVersion": "0.2",
    "name": "Demo line",
    "createdAt": "2026-01-01T00:00:00Z",
    "source": {
        "tiaVersion": "V21.1",
        "project": null,
        "hmiDevice": null,
        "deviceType": "PcRuntime"
    },
    "languages": ["en-US"],
    "registry": null,
    "contents": {
        "screens": [],
        "faceplates": [],
        "scenarios": ["scenarios/all-off.json"],
        "sources": []
    }
}
```

- The schemas in `schema/` use the `$id` base `https://czarnak.github.io/deifinu/schema/v0/`.
  `bundle.schema.json` and `scenario.schema.json` reference shared definitions in `common.schema.json`.
  Relative paths use forward slashes and may not contain `..` or start with `/`.
- A **scenario** is a named set of tag values: `{"schemaVersion":"0.1","name","description"?,"values":{"Demo.Motor1.Running":true}}`.
- Schema 0.2 bundles carry projected screens, embedded faceplates, verbatim VCI sources and an inventory report.
  Schema 0.3 adds a project graphics index at `contents.graphics`. Versions 0.1 and 0.2 remain readable.
- `examples/minimal.deifinu/` is a synthetic example used by tests.
- `examples/render-demo.deifinu/` exercises synthetic screens, a screen window, a faceplate with an embedded
  graphic, and the schema 0.3 project graphics index.

### Saved compiled resources

The desktop app and CLI read Saved RDF directly. To include compiled resources for one selected VCI device, choose
its `IM/HMI/I/<device>/Saved` directory in the desktop workspace or run
`deifinu-cli vci bundle <workspace> <destination> --compiled <Saved>`.
`deifinu-cli graphics probe <Saved>` inspects the selected compile offline.

An unverified offline pairing requires an explicit Saved folder with overlapping screen names and compatible identity
evidence. Review the inputs and confirm separately in the app or with `--confirm-unverified-compiled`. The bundle
records the result as `user-confirmed`. Conflicting identity evidence stops the export. For a live bundle with
compiled resources, choose Saved under the attached project. The reader corroborates the project and HMI software
with reported identity evidence. A live bundle produced without compiled input carries
`live-compiled-device-unconfirmed`.

Identity and freshness have separate states. For an offline workspace, an older compile timestamp can produce
`stale-compiled`. Live export writes fresh VCI files from the attached project, so their modification times
cannot establish compile freshness. The selected compile carries `compiled-freshness-unverified`. A separate
`unsaved-compile` warning describes differences detected in the device's Context compile.

The desktop and CLI bind compiled requests to their selected input. Publication rechecks the Saved and VCI
snapshots before exposing a folder or archive. The desktop also rechecks before switching the viewer. A moved,
changed or inaccessible selection stops the request. Start a new VCI-only request by clearing the selection in
the app or passing `--vci-only` on the CLI.

Fingerprinting opens the TIA project file read-only with `FileShare.ReadWrite`, allowing TIA Portal to
keep a writer open. RDF and VCI files retain read sharing only. The project file remains part of the
snapshot. A sharing violation or failed digest check stops the operation and requires a fresh read.

For offline and live `vci bundle`, `--json` writes one result to standard output. Progress and human-readable
diagnostic messages go to standard error. The exit code records success (`0`), operation failure (`1`) or
usage error (`2`). Structured failures include diagnostic codes that callers can use without parsing messages.

Deifinu reads compiled resources from `Saved`. A compile without saving goes to `IM/HMI/I/<device>/Context`. Saving
moves it into `Saved`, but closing TIA Portal without saving leaves it behind as discarded work. When a device's
`Context` holds a file that `Saved` lacks or holds differently (excluding `config/config.levelDelta`), the
graphics index gets an `unsaved-compile` diagnostic that asks the user to save the project in TIA Portal.

The worker's `hmi.compile` method and the CLI's `live compile` command use
`Device.GetService<ICompilable>()`. The HMI software and its device item offer no compile service. The device
compile covers the hardware configuration and the HMI software, marks a clean project modified, and writes only
`Context`. `Saved` stays untouched until the project is saved. With no engineering change since the last save, the
new `Context` equals `Saved` apart from a `config/config.levelDelta` file. TIA Portal also writes `Context` by
itself after engineering changes.

Deifinu can save a TIA project only when the user explicitly requests it during a compile
(`hmi.compile` with `"save": true`, CLI `live compile --save`). `CompilePlan` applies these rules.

| Situation                                                  | Compile                                       | Save                                                  |
| ---------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------- |
| Save not chosen                                            | Runs, also on a modified project              | Never; the CLI reminds the user to save in TIA Portal |
| Save chosen, project already has unsaved changes           | Refused with `project_modified`, nothing runs | Never                                                 |
| Save chosen, compile `Success`, `Information` or `Warning` | Runs                                          | `Project.Save()` in the same worker call              |
| Save chosen, compile `Error` (or an unknown state)         | Runs                                          | Not saved; `notSavedReason` says why                  |

The result adds `saved` and `notSavedReason`; a save TIA Portal refuses (for example one that needs a new project
version) is reported in `notSavedReason`, not thrown. Saving moves the compile into `Saved`, so Deifinu then reads
it.

#### Reader and bundle boundaries

`Deifinu.Rdf` defines the typed binary reader independently of Core and the bundle schemas. Core validates
device pairing, resolves selected dependencies and projects the records into the [bundle contracts](../schema/README.md).
The reader limits a file to 32 MiB, total bytes to 128 MiB per read, a UTF-8 string to 1 MiB, and a table to
100,000 entries. The maximum nesting depth is eight and the reader deadline is 30 seconds. Each fingerprint
pass allows up to 8,192 files, 512 MiB and 30 seconds.

Published bundles use a 64 MiB total UTF-8 budget for projections, faceplate definitions, inventory, and graphics
and list indexes. Renderer-consumed YAML is limited to 16 MiB per file and 64 MiB total. Raw VCI ingestion still
allows files up to 32 MiB. Archive-only sources are subject to the separate archive limits. Importing an existing
decoded capture keeps valid definitions from a mixed capture. [Reviewed Saved registration](#faceplate-registry)
requires the entire reviewed selection to pass. Bundle publication rejects an invalid linked legacy definition.

The reader takes the device's resource system ID from catalog 1 in `general/main.rdf` when present.
It checks the software name against `DownloadTask.xml` when the manifest supplies one. A malformed
identity or conflicting name blocks the read. Older captures without `main.rdf` use the legacy ID 3.
The Saved fingerprint includes `main.rdf` when present. Faceplate graphic and localized text references
must belong to the device's resource system. Property 100 (`Authorization`) retains its identifier as a
restriction, even if the same numeric IDs could resolve to an image or text.

The neutral image library supplies PNG and SVG payloads. The writer validates each image and limits entries to
8,192, individual images to 32 MiB and total expanded image data to 128 MiB. It uses saved names where available
and checks compiled references against the VCI items and their converter slots. Images without a unique name use
`graphic-<id>`. The index records names, paths, dimensions where available, byte counts and SHA-256 digests.
Image IDs are scoped to a compile. Resolve project graphic references by exact, case-sensitive key using
the whole graphics index. Apply these rules independently of image and diagnostic order.

| Evidence for the requested key | Resolution |
|---|---|
| Multiple images, including a named image and an unnamed image with the same generated alias | Ambiguous. Block the key. |
| `invalid-graphic`, `unsupported-graphic`, `unsupported-image-locale` or `graphic-reference-unreadable` identifies an excluded name and ID | Reserve that name. Another image cannot supply its bytes. |
| `graphic-name-conflict` | Block the key unless a unique retained named image owns it and the conflicting association points to a different ID. The compiled name takes precedence over that stale VCI association. |
| A single retained name or generated alias with no blocking evidence | Use that image. Unjoined references, warnings without an identity and omissions of other names do not override it. |
| No match | Report the missing key. |

An unresolved required key blocks complete export. An explicitly accepted partial preview retains a
placeholder and identifies the key. Qualified resource references still require their matching IDs.
The editor offers only actual retained names.

The dependency check covers resources reachable from selected screens, including list defaults, conditional values
and nested faceplates. Required gaps stop publication. Defects whose scope is known to be outside the selection
produce warnings. An explicit partial preview shows the omissions for a trustworthy snapshot. A corrupt root
or a device mismatch stops compiled preview as well as export.

Compiled resources enrich the viewer's render model. The editor uses the retained SIMATIC SD engineering
sources and their capture baseline for changes and import review. Import approval applies to the reviewed target.

#### RDF catalog coverage

The recorded comparison baseline uses compiled snapshots from Unified PC Runtime targets 21.0.1.0 and
21.1.0.0, plus Unified Basic panel snapshots at 21.0.1.0. It compares image IDs, names and payload bytes,
ordered resource-list entries, and selected faceplate fields with independent archived outputs. Matching
field values from older snapshots provide evidence for those mappings. A behavior comparison also requires
independently expected results and the matching identification, localization, graphics and other dependencies.
Further qualification requires independent evidence for each target and panel model.

| Catalog | Compared or projected | Parse-only or unsupported |
| --- | --- | --- |
| Main identity (1) | HMI software name and resource system ID from the observed layout | Other main directory entries are checked for bounds and skipped. |
| Identification (26, 27) | Object and element IDs, names and device pairing | Identification translations and extra element properties are consumed for layout validation. |
| Images (512, 517) | Neutral PNG and SVG IDs and bytes. Names are resolved through identification and screen references. | Localized image libraries are inspected for affected IDs. Localized image projection and other image formats are unsupported. |
| Resource lists (514, 521) and text libraries | Supported range and bit modes, defaults, localized text entries and resolved graphics | Unreadable records, unsupported modes and unresolved references produce diagnostics. |
| Screen (273), items and parts (274, 288), bindings and converters (275, 293) | Observed item and property mappings, bindings and converter values. Screen references also help resolve image names. | Unknown child layouts and unmapped properties can prevent full behavior reproduction. |
| Faceplate interfaces (321), screen events and modules (276, 277), local tags (336) | Observed interface, script event and local state mappings, with exact links for packaged nested definitions | Parsing a script or restoring an event handler establishes its captured data. Runtime behavior requires a matching trace. |

### Rendering and tag simulation

The web reader loads text libraries, font libraries, and tag tables directly from the exported YAML in `source/`.
It retains manifest-declared files for on-demand graphic reads. Desktop sessions serve the same viewer inputs
through the host bridge. Both transports feed the same TypeScript normalizer and renderer.
Project graphic references resolve by name through the graphics index. The viewer loads PNG and SVG through
image Blob URLs. Unresolved references retain a placeholder and appear in Problems.

The normalizer derives a render model when a bundle opens. The inspector records whether each rendered value came
from the export, a binding, a measured TIA Portal default, Siemens documentation, or a neutral fallback. The viewer
draws window and faceplate instances recursively with clipping and cycle and depth limits. Saving the render model is
an explicit debugging action.

A VCI export leaves out every value equal to its type's default. The measured defaults fill those gaps for screen
items and screens. They come from the live defaults probe (`hmi.probeDefaults`, CLI `live probe-defaults`), which
creates one object of each rendered type on a scratch screen in a disposable project, reads every attribute and
deletes the screen again. `web/scripts/measured-defaults.mjs` turns the probe folders into
`web/src/render/defaults/measured.ts`. It drops the keys the probe screen's export writes anyway (size, position,
points), because those are creation values, not defaults, and it refuses probes that disagree. In V21.1 a Unified
Basic and a Unified Comfort panel report identical defaults. Compiled faceplate content has its own form and keeps the
documented and neutral defaults.

The screen inspector opens in **Editor** preview and draws objects hidden at rest. **At rest** applies exported
and evaluated visibility. Both previews use the current simulated tag values, which initially come from exported
start values or a typed zero. When an opacity binding would make an object fully transparent, **Editor** draws it
with its configured or default opacity. The object tree can show or hide a layer, group, or individual object
in either view. Hiding an ancestor hides its descendants
and preserves each descendant's setting. **Reset visibility** restores the current preview defaults for the screen.

The viewer creates one typed tag store per open bundle. The store is shared across screen navigation and embedded
screen windows. Faceplate local tags are scoped to their instance. Writes through an interface alias target the
upstream tag or member. Compiled interface metadata supplies types when its upstream alias or member is absent
from the VCI tag declarations. Manual edits, scenarios, and editable I/O fields use the same validation and write log.
The host retains the latest 2,000 changes in a circular buffer for the inspector. The script worker's
mirror retains no history. Values, timestamps, scenario inputs and notifications are independent of log eviction.
Changing the viewer language updates `@CurrentLanguage` for bindings that use it.

The scene records dependencies between tag addresses and bound nodes, including faceplate instances. A write evaluates
affected nodes, updates affected subtrees and visibility, and shares unaffected nodes between scenes. The binding
evaluator handles tags, range and single-bit tables, expressions, property links, lists, and flashing. Expressions
use Deifinu's operator evaluator. Binding traces contain the reads, matched row or default, and property result.
Problems reflect current evaluation failures and unsupported binding kinds. The flash clock supplies the same
phase for all bindings at a configured rate.

Integer range bindings compare exact values, including signed and unsigned 64-bit limits. Exported integer
values outside JavaScript’s safe range are decimal strings in parsed projections. A legacy numeric value or
range bound that already lost integer precision produces a binding diagnostic. Real ranges floor numeric
samples and bounds, and text ranges compare lexically. Decimal I/O formatting preserves exact integer digits
with the selected locale, including grouping and fixed-point zero padding. Editing a formatted integer accepts
its trailing fractional zeros and retains the exact whole value.

When horizontal alignment is omitted, the renderer centers screen text items, faceplate text items and text boxes,
and numeric I/O field values. Explicit alignment and supported bindings take precedence.

### Compiled text and graphic lists

The reader decodes the device's text and graphic list libraries and localized text resources from Saved.
It resolves named list references from screens and element IDs from faceplates.
VCI exports normally use bundle format 0.5 with producer name and product version. Graphics and lists are
independently optional. When lists are present, the manifest declares `lists/index.json` in lists index format 0.4.
The index stores list modes, entry conditions and defaults. Text values are keyed by locale. Graphic entries reference
images by their graphics index name. Legacy bundle formats 0.1–0.4 remain readable. Export warnings identify missing
compiled resources. The same saved-input rule applies to live VCI acquisition.

A nested definition graph is resolved against one registry snapshot and the selected Saved inputs.
The exporter checks the descendants and their Saved dependencies before publication. Bundle format 0.6
records the resulting exact child links and any verified list remappings in the manifest. Each link addresses
the container by its definition element ID. During normalization the viewer uses the packaged link and the
container's interface properties, then allocates state by the full placement path.

At render time, list bindings use the simulated tag value to choose an entry. Symbolic I/O fields and text bindings
also use the viewer language for localization. Missing entries or graphics surface in Problems.

### Offline simulator verification

CI checks the synthetic scenarios and stress screen. To inspect a scenario manually, open the
[example](../README.md#try-the-example), switch between **All OK** and **Faulted** on **Dynamics** and
inspect a selected indicator's **Bindings**. A list can have a tracked tag dependency even when
its current value matches no entry.

## Reading from TIA Portal

- **Screens** are read from existing WinCC Unified V21.1 VCI exports or acquired directly through Openness.
  The reader preserves the native source packages and projects screen items, groups, and layers for offline
  inspection. Live read qualification covered the available panel and PC-device fixtures. Runtime parity is a
  separate validation step.
- **Faceplate types** are read from the HMI device's Saved compile. A Saved capture can supply definitions for
  the current bundle or be reviewed for explicit registry registration.
- **Instances** reference a compiled type and exact version through `ContainedType`. For example,
  `Motor_V_1_0_2` identifies `Motor` version `1.0.2`.
- Faceplate types are **read-only**. The target TIA project must already contain the required faceplate library.

## Faceplate registry

Faceplate libraries are shared across many projects, so decoded faceplate types are stored once in a **registry**
and reused.

- **Registry selection** uses a local folder chosen by the user. The desktop app can remember one explicitly
  selected default. The registry must be outside the Saved source folder.
- **Identity** uses the contained type (name and version) and the semantic content hash. A library version GUID, when
  available, is retained as metadata. Its stability across projects remains unverified.
- **Conflicts** (same name and version, different content) are kept, not overwritten. The conflict is flagged and the
  user picks which variant screens resolve to.
- **Capture review** shows the Saved definitions, dependencies, diagnostics and registry differences.
  `faceplates inspect` reviews all types by default. With `--type`, review includes the exact type and its
  nested dependencies. `faceplates register` stages the same scope again and verifies the review token against
  the registry location and state, selected type, definition files, diagnostics and dependency evidence. Required
  conflict choices must identify reviewed candidates. A blocking error prevents the entire reviewed write.
  Existing decoded captures use the separate `faceplates add` path.
- **Simulation warnings** allow registration only when the severity is `warning` and the code is
  `rdf-tag-quality`, `rdf-bidirectional-write` or `rdf-authorization-restricted`. Unknown and untyped
  diagnostics block registration. The version 1 registry index stores optional warnings by definition hash.
  Reopening a registry exposes them in the desktop app and in `faceplates list --json`.
- A bundle names the registry it resolves against (`registry` in `bundle.json`).

The viewer derives restrictions from the compiled properties and bindings packaged with each definition.
The simulator reads values without propagating compiled tag quality and disables write-back through
bidirectional bindings. It treats affected `ProcessValue` bindings as read-only. Protected items and their
descendants cannot receive simulated user interaction, even when a binding enables the object. Registry
selection and script approval grant no authorization. See the [review and recovery steps](guide/troubleshooting.md#review-and-register-compiled-faceplates).

## Renderer and debugger

The viewer combines three layers.

1. The **static renderer** draws screens and faceplates at rest.
2. The **dynamization engine** evaluates property bindings against simulated tags and scenarios.
3. The **script runner** executes approved scripts against a simulated Runtime API. JavaScript
   `Proxy` objects intercept access to that API.
    - **Tier 1 gaps** (runtime API members the mock does not implement yet) **stop the script** with a clear error.
      They never silently "work".
    - **Server-only subsystems** (for example alarms, logging, user management) log **"not simulated"** and continue.
    - Both are shown in a **Problems panel**.

### Script worker isolation

Production builds set a Content Security Policy before the app loads. The policy blocks external connections
and allows workers to start only from blob URLs. Development builds omit it so Vite's inline React preamble
can load. Bundle execution requires the production policy.

A module worker starts from a blob created by the app so it inherits the document's policy. The app turns
checked script text into factory modules and sends their blob URLs through a private `MessagePort`. Each
context calls its factory once and keeps its own state. Before importing a factory, the worker disables
network and storage APIs including `fetch` and `indexedDB`, nested workers, and default messaging. The
desktop host subscribes to messages from the WebView window. The worker sends no messages through that bridge.

The Chromium preview test verifies both CSP denials, including a request from a nested worker and a font
load. It also checks context isolation, the private port, time-zone formatting, and recovery after an
endless loop. In a separate offline desktop check, WebView2 started the module worker at the app's virtual
host, responded to a button click during the loop, and recovered after the watchdog stopped the loop in 2.001
seconds. The desktop check used a temporary page with synthetic code.

The Scripts panel analyzes bundle sources when a bundle opens. It lists recognized API use by member and
by script, with a link to the affected item where available. Its JSON export includes only API names and
counts grouped by script. One table records operation support for the inventory and the worker, based on the
[WinCC Unified V21 JavaScript object model](https://docs.tia.siemens.cloud/r/en-us/v21/wincc-unified-javascript-object-model-rt-unified).

The worker mirrors the simulator's TagStore. It receives canonical scalar values and their write times,
and resolves aliases and conversions with the same code as the app. A script context keeps its module
state across invocations. Static imports and literal dynamic imports resolve through the bundle catalog.
The offline mock reports `UpdateTag` and `ChangeDBName` as unavailable because both require PLC access.

Bundles open in Inspect. Run requires permission tied to the SHA-256 of the script modules. A build from
a desktop TIA read can enter Run automatically. The desktop remembers a receipt for the exact saved
bytes when it exports an archive from a live TIA read. Reopening that archive supplies desktop
provenance to the script-hash permission check. A disk workspace and archives exported from it still ask.

Each invocation, timer, and resumed await has its own watchdog. A timeout stops that worker and disables
the originating handler until the user enters Run again. The session stops after three interruptions in
30 seconds. Inspect pauses timers on acknowledgement and lets admitted asynchronous work finish. The main
thread checks the whole write report against the invocation scope and the simulator's current values
before it replays the writes. Invalid writes, contradictory reports and a previous-value mismatch on a
tag the simulator has never written stop the handler and resynchronize the worker. When a write is
based on a stale value for a tag the simulator has changed, that write and subsequent writes to the
same tag in the report are dropped. The simulator sends its current value back to the worker and
applies the rest of the report.

The simulator caps a chain of tag and automatic triggers at 256 invocations along any one
dependency path. Each independent input starts at depth one. Siblings share the same depth.
A trigger write adds one level, and coalesced changes retain the greatest contributing depth.
Causality is preserved across interface event handlers, synchronous system tag updates and
late script continuations. The worker echoes the originating depth in its opaque target ID.
Cyclic deadlines and timer callbacks start new chains when they write tags.

Before calling a 257th trigger, the session returns to Inspect, records the affected script,
terminates the worker and cancels scheduled work. It keeps completed writes. A later explicit
Run uses the normal approval checks and a fresh snapshot. This limit can also stop a finite
chain longer than 256 calls. It does not impose a total call limit on a screen.

## Screen editor and agent CLI

The [screen editor](guide/screen-editor.md) and [CLI](guide/screen-editor-cli.md) share operations on retained SIMATIC SD sources.

The file-scoped command `edit screen-file <source> --ops <batch.json> (--out <new-directory> | --dry-run)`
accepts a UTF-8 VCI screen and its standard text, font, event and trigger companions. It writes the
resulting package into a new directory in one publication step. An empty batch copies the package byte
for byte. Its JSON response reports the changed filenames, the resulting fingerprint and any diagnostics.

The batch names the `screen` and lists its `operations`. Value edits include `moveItem` with
`left` and/or `top`, `setProperty` with `property` and `value`, `setText` with `text` and an optional
`language`, and `bindTag` with `property` and `tag`. Each also takes an `item` name. `bindTag` retargets
an existing direct binding and keeps its TIA metadata. Supply `expectHash` to guard edits against changes
in any member since the last read. A dry run with an empty batch returns the current fingerprint.

The CLI and live editor fingerprint five roles in order. These are screen YAML (required), text library, font
library, event module, trigger module. Each absent role contributes a single byte `00`. Each present
role contributes `01` followed by the 32 raw bytes of SHA-256 over its exact file bytes, including
any UTF-8 BOM and line endings. SHA-256 over these five concatenated records, encoded as 64 lowercase
hex digits, is the screen hash. An empty file is present. The [shared vectors](../tests/fixtures/screen-fingerprints.json)
use UTF-8 strings and JSON null for absent roles.

Paths are outside the digest. A single case-insensitive match for a role keeps its original spelling
when editing in place. Ambiguous aliases, unknown same-stem `.screen.` companions and project resources
shared with the package are refused. Project edits use declared sources and guard the original bytes
and absent paths independently of the hash. Standalone edits discover siblings in the input directory.

Object operations include `addItem` (`type`, `name`, optional `layer`, `set` and multilingual `text`),
`copyItem` and `renameItem` (`item`, `name`), `deleteItem` (`item`), `orderItem` (`item`, zero-based `index`
from back to front), `createLayer` (`index`), `setLayerVisibility` (`layer`, `visible`), `moveItemToLayer`
(`item`, `toLayer`), `groupItems` (`items`, `name`) and `ungroupItem` (`item`). A target can specify its
`layer` when a name is ambiguous. `setEvent` can bind a screen navigation or tag action, a JavaScript
body, or an existing exported function. Use a null action to remove a binding. `setPropertyScript`
stores an Automatic property handler in the screen's virtual trigger companion. Both companion
writers preserve existing exports.

Editable projects keep script approvals in the local profile, scoped to the project and the exact
reviewed sources and bindings. Run can isolate a handler authored in the app when it has no module
dependencies. The isolated session loads only the exact authored declarations and their matching
bindings. Running other project scripts requires review when the project has no approval for the
current sources and bindings.

`moveItemBy` translates an object by integer `dx` and `dy` in its parent coordinate system.
`resizeItem` takes `width` and `height` in the object's unrotated coordinate system, with optional
`dx` and `dy` to move its origin. The editor uses these operations for pointer and keyboard changes.
Arrow keys move by one pixel, Shift with an arrow moves by one grid step, and Ctrl with an arrow resizes.

`setItemPoints` replaces the local coordinates of a line, polyline or polygon. Its `points` array
uses integer `x` and `y` values and leaves the object's origin in place. `pasteItems` takes a target
`layer` and a clipboard payload with the source screen, its YAML, the selected objects, and any
referenced text or font companions. Paste preserves tag bindings and remaps local library entries.
The editor constrains paste to screens in the same project and HMI device.

`setTypedProperty` validates a catalogue property by its VCI `path` and scalar `value`. Graphic names
must resolve to an unambiguous retained image in the project. `setItemTexts` and `setItemFonts` take a
`values` map keyed by culture and preserve unedited translations. Fonts use the captured VCI fields
for family, size, italic, underline, strikeout and weight. A first localized edit initializes the language
list for a project that has no captured languages.

`setItemBinding` attaches a captured tag to an object property. Its `binding.kind` selects
a direct tag, finite range, single bit, text list, or graphic list. Range rows use integer or real
bounds and color values. Single-bit rows use colors or Boolean values and take an explicit fallback.
Project edits check the tag on the destination HMI device and resolve lists by kind.
Place a captured faceplate with `addItem` and its `ContainedType`, then use `setFaceplateInterface`
to set a supported scalar value or bind a compatible captured tag.

`project create <destination.deifinu> [--from <vci-export-or-bundle-folder>]` creates a new editable
folder. It keeps the viewer's bundle format and stores the original export under `.editor/baseline/`.
`project inspect <project.deifinu>` returns the screen names, source paths and fingerprints. Use
`--screen <name-or-source-path>` to narrow the results and `--kind` to query screens, objects, tags,
faceplates, scripts, lists or graphics.

`edit apply <project.deifinu> --ops <batch.json> [--dry-run]` accepts the same object batch as
`edit screen-file`. Use the source path for `screen` if two screens share a name. The command checks that
references are captured and updates the screen view alongside the retained source. Open the result with
the existing bundle picker. Add `--live` to apply or preview the batch against the open desktop draft.

The CLI uses `ScreenPackage.WithEdits` to prepare retained screen files for both commands. The file
command reports filenames and publishes a copy when given an output directory. Offline project edits
merge any import rewrites first, compute the fingerprint from the final bytes and commit source, view
and history together. A live batch goes to the open desktop editor once. It never falls back to a disk
edit. If reporting a published change fails, the CLI tries to warn on a separate standard error stream
and returns failure without repeating the command.

Run each screen operation in its own batch. `createScreen` takes `name`, `width` and `height`.
`copyScreen` takes a source `screen` and a new `name`. Both accept an optional relative `directory`
under a device's `Screens` tree. Only screens created or copied in Deifinu accept `renameScreen`
(`screen`, `name`) and `deleteScreen` (`screen`). A rename retains the viewer path. The
`setScreenProperties` operation takes any combination of `width`, `height` and `background`.
The editor and CLI use the same screen rules and generate a new view after each edit. Use
`edit undo <project.deifinu>` to restore the previous batch. Undo checks the versions of changed and
guarded files before writing. It retains up to 50 batches within a 64 MiB history.

Use `diff <project.deifinu>` to compare with the captured baseline. `check <project.deifinu>` validates
the retained resources and dependencies. `check <source.screen.hmi.yml>` runs screen checks directly
against an export and its adjacent files. Destination faceplate availability requires a complete
library inventory for the target device.

`render <project.deifinu> --screen <name-or-source-path> --out <new-image.png>` writes a PNG and a
matching `.layout.json` file. The report lists overlapping objects in the same scene, objects outside
the screen and text that does not fit its box. The command renders a project snapshot using the
desktop viewer components in an isolated WebView2 window. The desktop application must be installed
alongside the CLI.

The desktop editor and CLI share a folder lock. The editor saves against its latest accepted disk snapshot.
An interrupted desktop or CLI write is recovered the next time either opens the project. The editor's
unsaved recovery copy is stored in the viewer profile and can be restored against the same project
revision. Deifinu Web can export an editable project ZIP. Chrome and Edge also support saving to a
selected folder, with disk version checks before writing. Where available, Web Locks serialize
cooperating tabs that share an origin and project recovery key. Other writers can still race a save.
Browser folder writes commit one file at a time. On failure Deifinu checks the current file and
previous writes against their expected versions before attempting to restore them. A write can
become visible even if closing its stream fails. Recovery is best effort because a writer can act
between the final version check and close or removal. Concurrent creation of an identical empty
file can also be indistinguishable from the browser's placeholder.
Export a project ZIP from the browser when a rename or deletion removes an existing project file.

`describe item-type HmiButton` returns the same element catalogue that the screen inspector uses.
The catalogue targets WinCC Unified PC Runtime engineered in TIA Portal V21.1. It reports known
property paths, choices and events with their evidence sources. A measured default is marked
`omission` when the export leaves the field out and `creation` when TIA emits the initial value.
The inspector warns when the bundle's device type or TIA version falls outside the measured profile
or is unknown. Unmeasured fields appear without a default or a range.

**Editable resources.** Deifinu edits screens and their elements, scripts and internal tags. Screens can reference
existing text and graphic lists, PLC tags, graphics, user data types and faceplate types. These resources must
already exist in the target TIA Portal project.

**One project, TIA Portal's own files.** The `.deifinu` folder becomes the editable project. The editor changes the VCI
files that the bundle already keeps under `source/` and preserves unrecognized content. The viewer's screen
projections are rebuilt when edits are saved. An unchanged copy of the captured source files makes edits visible.
The desktop editor watches the folder and compares the new disk snapshot, the last loaded snapshot and its draft.
Independent object changes merge when their identities and affected files can be resolved safely. Overlapping
object edits and ambiguous changes require the user to choose a version, with file-level resolution where needed.

**Windows and web editing.** The WPF app, Deifinu Web and the .NET CLI share the TypeScript editor.
The .NET CLI hosts it through ClearScript V8, with Node.js as the fallback. Mouse, keyboard and
agent edits are the same operations in one undo history.

**Agents work on files first.** CLI commands take and return JSON. The Windows desktop live link uses a local named
pipe scoped to the current user and the open project. It starts disabled and can be paused or disabled from the editor.
An accepted live batch uses the draft's undo history. The user saves the draft and controls simulator script permission
from the app. See [Working with an agent](guide/screen-editor.md#working-with-an-agent).

**Only a person can approve an import.** An agent can prepare an import plan. Approval is a desktop app action scoped to
one plan and one run. The desktop review presents the approval controls for both import routes.

`tia plan <project.deifinu> --target-export <folder> --device <path> --out <new-plan.json>` compares the
editable project with a complete, fresh SIMATIC SD export of the selected device. Repeat `--screen`
to restrict the plan to particular screens. Run `check` on the editable project first for source preflight.
The command writes a review file. Open it with **Review
import plan** in the desktop app. The app reads the input files again at approval and requires a
confirmation that the export is complete and fresh, plus a separate replacement choice for each
existing screen. A detected responsive grid blocks replacement
because its layout does not survive the export.

After approval, the app creates a new handoff folder with `approved/`, any required `backup/`, an
empty `workspace/` and `instructions.txt`. The backup stores the exact target packages from the
reviewed export. For a replacement, export the current screen into the new workspace to map the
exact TIA row, then follow the instructions to copy the approved package and import that row.

After import, `tia verify <approved-handoff-folder> --target-export <fresh-folder>` compares the
approved packages with a fresh SIMATIC SD export from the same device. The result names missing
or changed objects, text, bindings and events. It resolves generated references and tolerates
formatting changes while checking the stacking order of overlapping siblings. The comparison covers
data represented in SIMATIC SD. See the [CLI guide](guide/screen-editor-cli.md) for the full loop.

**Getting files into TIA Portal.** The desktop app offers a SIMATIC SD workspace handoff and direct Openness import.
Direct review binds the plan to the attached project and device. Direct execution requires a clean target, checks it
again after approval, writes the backup and processes internal tag tables, global scripts and screens in that order.
Each item is read back before the next import. A failure stops the sequence and records the outcome of each item.
Deifinu leaves the target unsaved so the operator can verify the results in TIA Portal before deciding whether to save.
See [Import into TIA Portal](guide/screen-editor.md#import-into-tia-portal) for supported routes and restoration steps.

- Before the import, checks cover what TIA Portal is known to reject or drop. One broken reference can reject a whole
  screen.
- After the import, a fresh export is compared object by object. TIA Portal can report success and still leave objects
  out, for example a group inside a group.
- Edits to objects on existing screens, including rename and delete, require explicit approval to
  replace that screen in TIA Portal. Take the backup before replacement.
- Renaming or deleting a screen, script or tag that already exists in TIA Portal is blocked, and so is clearing a value
  that is already set there, because an import cannot carry that over.

**Device and elements.** The editor targets WinCC Unified PC Runtime and warns that limits are not checked
on screens for other devices. The 20 supported element types are rectangle, circle,
line, polyline, polygon, elliptical arc, text, text box, IO field, symbolic IO field, button, graphic view, faceplate
container, group, screen window, toggle switch, bar, slider, checkbox and clock. Other elements are kept unchanged and
shown as locked boxes. Dynamic properties can use tags, value ranges, single bits, existing lists and scripts.

**Scripts changed by an agent** run in the simulator only after the user allowed that change.

## Accessibility and installation

- Plain-language UI; English strings live in one module so the UI can be translated.
- The **System check** panel (desktop app) and `deifinu-cli doctor` report Windows and WebView2 readiness.
  The live engineering checks cover .NET Framework 4.8, TIA Portal V21.1, Openness assemblies and membership
  in the "Siemens TIA Openness" group. Saved RDF decoding uses the local desktop app or CLI.
- The desktop app and the CLI ship with the worker in a `worker\` folder next to their executables. The desktop app
  requires [WebView2 Evergreen](guide/installation.md#requirements), including on offline PCs.
- Deifinu Web is a static site that opens bundles from a local folder or ZIP archive.

## Openness AllowList

TIA Portal can ask the user to approve an Openness connection. Its AllowList identifies an application by
**path, date and file hash**. A changed worker can require another approval.

- The worker is the **only** process that connects to Openness. The packaged hosts verify the worker files
  and cache them in a directory named by their combined hash. Updates with the same worker files reuse
  that path. A changed file set gets a different directory.
- Worker changes are kept small and infrequent; most features live in the host and the UI.
- `Deifinu.Contracts` ships with the worker, so it contains only the worker protocol. A test lists its public types and
  error codes and fails when something else is added.

## Development without TIA Portal

CI runners have no TIA Portal. The .NET code compiles against **compile-only reference stubs** (`reference-stubs/`
sources, generated DLLs in `ref/`) that expose only the API surface Deifinu uses. A verification script checks that
the committed stub DLLs match their sources. Siemens binaries are never redistributed. Local builds without the stub
flag automatically use the installed TIA Portal V21.1 assemblies when the matching references are available.

## Desktop update feeds

Each `releases.<channel>.json` Velopack index is paired with a `deifinu-updates.<channel>.json` packaging manifest. Version 1 of the manifest has five fields.

| Field               | Value                                                              |
| ------------------- | ------------------------------------------------------------------ |
| `schemaVersion`     | Integer `1`                                                        |
| `packageId`         | `DeifinuDesktop`                                                   |
| `channel`           | `stable` for final releases or `beta` for prereleases              |
| `runtimeIdentifier` | `win-x64`                                                          |
| `indexSha256`       | SHA-256 of the exact Velopack index bytes as 64 hexadecimal digits |

The packaging step verifies the package identity, version, channel, runtime, size and digest of each index entry before writing the manifest. A local folder pairs the manifest with its cumulative index. A GitHub release pairs it with the index for that release alone. Publish the manifest after the packages and index are in place, and include it in the release checksums. If the index changes, regenerate the manifest from the final index bytes.

Dispatch the **Release candidate** workflow from `main` after CI and Visual pass on that exact commit. The default dry run retains the packages, paired feed, checksums and verification evidence as one artifact. Stable versions such as `0.1.0` always use one full package. Versions ending in `-rc.N` use the beta channel. For the first beta in a test pair, disable `generate_delta`.

Only stable desktop packages enable the `Deifinu.PublicUpdates` runtime switch. It selects GitHub for a new profile with startup checks enabled and prereleases disabled. A saved preference takes precedence. The user chooses when to download and restart.

Use `scripts/publish-release-draft.ps1 -VerifyOnly` with the version, commit SHA, assets and evidence directories to recheck a retained artifact offline. Keep the same files through acceptance and staging. With separate approval, supply `-Repo` and `-ConfirmDraftUpload` in place of `-VerifyOnly` to stage the retained bytes. Dispatching with `dry_run` set to `false` builds a new candidate and stages it as an unpublished draft. Beta drafts require a private repository. Stable drafts have the prerelease flag off. Publication is a separate action.

Keep the `assets/` and `evidence/` directories together. Only the files in `assets/` go into the draft. The version 2 `evidence/release-manifest.json` binds the release notes by SHA-256 and each of the following reports by its unique relative path, byte count and SHA-256 digest.

- `current-build.json`
- `distribution-inventory.json`
- `viewer-inventory.json`
- `full-supplemental.json`
- `portable-supplemental.json`

If evidence is missing, duplicated, changed or from an older manifest, stop staging. Regenerate the complete set from the verified build and repeat offline verification and acceptance. Keep any unrelated files outside both directories. To exercise the producer and verifier with disposable inputs, run `pwsh -NoProfile -File tests/release/Test-ReleaseDraft.ps1` on Windows with the .NET Framework compiler installed. This check runs in both Windows CI and the release workflow without upload credentials.

If Upload is interrupted, rerun the failed job against its original Build artifact and use the logged release ID to identify the draft. Upload resumes only missing assets after verifying the pending tag, draft identity, target commit, release notes, and digests of the existing assets. An identical completed draft passes verification without another upload. A conflict requires inspection of the original artifact and draft before another attempt.

The desktop verifies the pairing before showing a full-package offer. It trusts the folder the user selected or the fixed GitHub repository. Downloads go into a separate cache and are checked against the selected index entry and the package's own manifest. Before an update can be applied, the desktop rechecks the cached file and the current source, prerelease preference and installed version.

Desktop and CLI sessions hold activity leases for their installation or portable folder. The desktop reserves its host and checks the other processes before a restart. A headless desktop process then waits for the originating desktop to exit before it invokes Velopack with the exact verified package. The persisted handoff identifies the participants by process ID and start time so ordinary launches remain blocked through the directory swap. This waiting step keeps Velopack's native wait timeout away from the original desktop session.

For verified per-user installations, Setup's desktop hooks add the directory containing `deifinu-cli.exe` to the user PATH and remove the entry when they can still identify it as their own. The ownership journal lives in the roaming settings folder because Velopack repair can replace the whole installation root. The hooks preserve existing entries and the registry value type. Portable and development paths leave the user PATH alone.

## Risks

| Risk                                                                                                                        | Mitigation                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Compiled runtime file format is undocumented and may change between TIA updates.                                            | Decoding is isolated in the reader; bundles record `tiaVersion`; registry stores decoded results so a change only affects new reads.          |
| Openness behaviour differs between TIA updates.                                                                             | CI validates the reference-stub build. Runtime behaviour needs verification on a matching TIA Portal installation.                            |
| TIA Portal can omit items during an import or leave changes unsaved after a failure. | Direct import uses the device's native import routes and reads back each item. Review the result and retain the backup until verification is complete. |
| Mock runtime silently diverging from the real runtime.                                                                      | Unimplemented API members stop the script; Problems panel; screens must still be checked in the real runtime before commissioning.            |
| Private data leaking into the public repository.                                                                            | `priv/` is ignored; `scripts/check-private-data.ps1` runs in CI; examples are synthetic.                                                      |
| Redistributing Siemens binaries by accident.                                                                                | Only compile-only stubs are committed; real assemblies are resolved from the local installation at run time.                                  |

## Decisions log

| Decision                                                                                                 | Reason                                                                                                                        |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Separate net48 x64 worker for Openness and .NET 10 for app and CLI.                                      | The targeted V21.1 Openness API uses .NET Framework 4.8. Isolation protects the host and keeps the AllowList identity stable. |
| NDJSON over stdio for host and worker.                                                                   | Simple, debuggable, no ports or firewall rules.                                                                               |
| Same request/response envelope for worker protocol and WebView2 bridge.                                  | One mental model and shared tooling.                                                                                          |
| WPF + WebView2 desktop host; the UI is a static web app.                                                 | One UI for the desktop app and Deifinu Web.                                                                                   |
| TypeScript, React and Vite for the UI.                                                                   | Unified scripts are JavaScript; the renderer runs them natively.                                                              |
| JSON Schema (draft 2020-12) as the single source of truth; types and validators generated at build time. | The UI's types and validators follow the schemas; no runtime code generation in the UI.                                       |
| Bundle = plain folder with optional zip.                                                                 | Easy to inspect, diff and share.                                                                                              |
| Faceplate types decoded from compiled runtime files, read-only.                                          | The screen export does not include faceplate type definitions. |
| Several named faceplate registries in user-chosen folders; conflicts kept and flagged.                   | Libraries are shared across projects and teams; silent overwrites would hide real differences.                                |
| Treat a library version GUID as metadata. | Offline registry resolution uses the contained type and content hash without assuming GUID stability across projects. |
| Dynamization engine before script runner.                                                                | Covers most visible behaviour first.                                                                                          |
| No Python in the shipped product.                                                                        | Fewer runtimes for users to install.                                                                                          |
| The editor changes TIA Portal's own VCI files inside the `.deifinu` folder.                              | Keeps everything Deifinu does not understand, including layers and groups.                                                    |
| One TypeScript editing core for app, web and CLI, hosted in .NET through ClearScript V8.                 | Deifinu Web edits without .NET; a second C# implementation would drift apart.                                                 |
| Import approval is a click in the app, with no CLI command or file for it.                               | An agent with a shell can answer prompts and write files, so neither can count as a person's approval.                        |
| App messages live in `Deifinu.Core`, not in `Deifinu.Contracts`.                                         | Editor work must not change the worker's files and bring back the Openness access prompt.                                     |
