# Native Deifinu preview

The Rust workspace builds a native desktop app (`deifinu`) and a command-line tool
(`deifinu-cli`). Both use the same Rust project store, bundle reader, simulator and
renderer. The desktop uses egui and opens the synthetic example on first launch.
The current Windows release and Deifinu Web remain available during the migration.

See the [desktop parity checklist](PARITY.md) for what the offline checks cover,
remaining differences and the tests that require TIA Portal.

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

### Make an offline preview ZIP

After the release build, use Git and Python 3.11 or newer from the repository root.
The embedded examples must match the committed synthetic files.
Keep the Cargo cache and the Rust toolchain used for that build. Choose a new
archive name. The package script prints its SHA-256 digest.

```sh
python3 scripts/test-rust-package.py --profile release
python3 scripts/package-rust.py --output native-preview.zip
```

On Windows use `python` if needed. The unsigned archive targets the build host.
It contains both native executables, checksums and notices. It excludes the
Openness worker, Siemens libraries and any user projects. Extract the whole
folder before running it.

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
5. In **Edit**, choose **New screen…**, set the name and size, then choose
   **Check changes → Apply to draft**. Open **Toolbox**, select an object and
   click the canvas. The new object appears immediately. Drag it into place.
   Each gesture adds one undo step. Use **Save project…** to review them together and save.

## Edit and simulate a draft

In **Edit**, placing, dragging, resizing, editing points, pasting, aligning and
reordering objects update the draft directly. Release the pointer or arrow keys
to finish one undoable edit. Use **Undo** or Ctrl/Command + Z to step back.
Layer changes and ungrouping also go straight to the draft.

For ordinary object fields, choose **Apply to draft** once. The editor checks
the change and shows any diagnostics before applying it. You can still use
**Check changes** to preview it first. Scripts, deletions, faceplate assignments
and batch operations such as **Duplicate series…** keep the separate check.

Draft edits update the preview and the local recovery copy. Your saved sources
stay unchanged until you confirm **Save project**. If the draft is empty,
**Save changes** can still save a checked form directly. Editing a field
invalidates its check.

- Search **Toolbox** for shapes, controls, displays, screen windows and captured
  faceplates in this project. Choose a layer, drag a component onto the screen,
  enter coordinates and use **Place here**, or use **+** to insert at the center.
  Escape cancels placement. **Snap** starts at 10 pixels. Hold Alt to bypass it.
- In **Edit**, each placed faceplate and screen window has one row in
  **Objects**. Drag anywhere inside it to move that instance. To inspect its
  internal controls, choose **Simulate → Inspect**.
- Select an object on its owning screen. Shift-click more objects on the canvas
  or in **Objects**. Drag to move the selection, drag a corner to resize or
  choose **Edit points** for supported lines and polygons. With the canvas
  focused, arrows move and Shift + arrows resize. Hold Ctrl or Command for grid
  steps. **Arrange** aligns to the first selection, changes stacking order or
  groups adjacent basic objects on the same layer. **Layers** creates, shows
  and hides layers and moves top-level objects between them.
- Use **Selection** to rename, duplicate, delete or copy. With canvas focus,
  Ctrl or Command + A, C and V select all, copy and paste. The clipboard stays
  inside this project and device. **Duplicate series…** previews numbered names,
  offsets and direct tag substitutions. Some objects with local converters,
  assets or handlers cannot be copied. Check the diagnostics before applying.
- Use **Edit properties** for supported values, colors and references. **Text
  and fonts** edits localized captions and styles. Use **Events**, **Property
  script** and **Bind tag** for behavior. **Project** contains **Global scripts**
  and **Internal tags**. Update affected references when renaming or deleting
  a tag. **Advanced batch (JSON)** accepts other
  [edit operations](../docs/guide/screen-editor-cli.md).
- Shift-click several items and open **Shared properties** in the inspector.
  Use **Apply to draft** for the common property, color, translation or font.
  Unchanged fields keep their individual values. For a line, polygon or
  polyline, edit point coordinates in the inspector. Lines keep two endpoints.
- Use **Tag and list bindings** to choose a same-device tag, a single bit,
  numeric color ranges with a fallback, or a captured text or graphic list
  where supported. The checked batch validates types and converter ranges.
- In **Project → Global scripts**, choose the module and select **Rename
  function…**, **Rename module…** or **Delete local module…** when offered.
  Apply or discard open script drafts first. Review the affected sources before
  applying changes. A captured module cannot be removed this way.
- Use **Project → Project name…** to change the display name. The folder,
  device and TIA project keep their names. Choose a device folder when creating
  or copying a screen. Set its size and background, including transparency.
  Graphic fields let you filter and preview unambiguous captured images.
- In **Internal tags**, choose a table to search names, edit comments or
  **Paste from Excel**. Paste tab-separated Name, DataType, InitialValue and
  Comment columns with an optional header. Blank cells keep existing values.
  Review the rows and choose **Check changes** to validate the batch.
- **Simulate** opens the current draft with scripts off. Review scripts again
  before running. Returning to **Edit** stops the worker. Applying edits, undo,
  redo and saving reload the preview and reset simulated values. Save any
  scenario inputs you want to keep first.

### Edit and review JavaScript

Type a dot or press Ctrl+Space to see suggestions for the active project and
device. Use arrows and Enter or Tab to insert one. Escape closes the list.
**Problems** (Ctrl+.) opens diagnostics with locations and proposed fixes.
Review a replacement before applying it. **API help** (F1) searches supported
Unified entries. F12 goes to a unique local declaration or previews a retained
same-device function, reference or API member. Alt+Left and Alt+Right follow
your local jump history. For a direct imported function, F12 or **Tools →
Modules** shows the applied export alongside a read-only preview of a kept
edit to the same module. The source and its companion must still match.
Completion and validation continue to use applied code.

**Tools** offers symbols (Ctrl+Shift+O), modules (Ctrl+P), go to line (Ctrl+G),
find and replace (Ctrl+F and Ctrl+H) and line comments (Ctrl+/). Switching
action kinds keeps alternatives for that dialog. Native diagnostics cover
stable aliases, literal writes, known calls and property returns. The editor
checks reachable branches of conditional returns separately. It can infer
matching scalar types across alternatives and follow common methods such
as `toFixed` and `trim`.
The editor tracks local scopes and shadowed names, suggests members for
known scalar tag reads and shows the active argument in a call. Review
suggested return fixes in the draft. It cannot infer arbitrary dynamic
names, runtime types or all paths.

Open **Checks** to choose Essential, Recommended or Strict script advice.
Filter by severity or category. Expand a rule to compare examples. Individual
rule choices override the profile. **Restore defaults** resets the session.
Choose **Save settings** to remember choices locally. Syntax errors and
mandatory project checks remain active under every profile.

The editor warns about recognized trigger feedback, repeated tag reads,
non-waiting writes and unsupported host calls. It flags known imports with
unapplied module drafts. Suggestions use the applied sources. Some checks
require a complete declaration or a literal name. Use the web editor for
full TypeScript inference.

Choose **Keep for later** on an event, property script or global module.
**Project → Script drafts** reopens, reviews or discards unapplied drafts.
They remain in memory and block closing or replacing the project. They are
excluded from saves, project ZIPs, undo and recovery. If a source or companion
changed, review it and merge anything you need into your script. Choose
**Keep my draft on this version**, then **Check changes → Apply to draft**.
Only applied edits are written by **Save project**.

### Trace project references

Use **Project → Project references…** in a bundle or draft. Filter by name,
location, kind or role. **Find uses** narrows the results to the selected
definition. Open a source preview or jump to its owner or target. The index
uses literal names and device scope. It flags ambiguous and dynamic uses.
A source preview can show the first text match in YAML or JSON. Large inputs
may reach the indexing limits shown in the dialog. Opening it stops simulation.

### Add a faceplate from a registry

1. Choose **Project → Faceplate registry…**. Open a dedicated registry or an
   empty folder outside the project. Choose a decoded capture folder and
   select **Review capture**. Check any missing graphics and invalid entries.
   **Add to registry** adds the listed new definitions.
2. Select a contained type. When variants conflict, check the hash and use
   **Set preference… → Save preference**. Existing embedded definitions keep
   their current versions.
3. Open an editable project and save any draft first. Return to the registry,
   choose **Embed in project…** and review the definitions, graphics and
   affected containers. **Embed and save** writes one transaction immediately.
   Use **Project → Undo last save** to revert it before saving other changes.

### Review, save and recover

Use **Undo** and **Redo** for applied edits. The desktop keeps up to 50 steps
and limits the previous file contents kept in memory. In Edit, Ctrl or Command
+ Z undoes a step, Shift + Ctrl or Command + Z redoes it, and Ctrl or Command + S
opens the save review. Text fields keep their own shortcuts. **Check project**
and **View changes** include the draft. After saving, **Project → Undo last save**
reverts the whole saved transaction. **Discard draft…** reopens the saved project.

**Close and keep draft** lets you return later. Open the same folder and review
the edits before selecting **Restore draft**. Only applied edits are recoverable.
The file `.editor/native-draft.json` can contain private text, scripts and tag
values. Keep it with the project. Save before exceeding 512 applied edits or a
16 MiB recovery file.

While a draft is open, **Save project… → Check external changes…** lists files
changed on disk. **Reapply draft** replays the applied edits on the newer
project, clears redo history and replaces the recovery copy. The preview must
produce exactly the same edited bytes without touching externally changed
files. Review the result and save separately. Changes to the same files or the
original baseline block replay. If you have already closed the draft and the
project changed, reopen read-only to keep the recovery copy.

**Project → Export project ZIP…** creates a separate snapshot of the current
preview, including applied edits and original sources. Pick a new file outside
the project. The ZIP excludes recovery data and undo history. Exporting leaves
your draft open.

To continue editing, choose **Project → Open project ZIP…**. Select the
archive and choose a new `.deifinu` folder under an existing directory.
The app validates the original sources and saved edits before opening the
new project. The ZIP remains unchanged. **Open ZIP** opens a read-only
preview. Choose **Project → Edit opened project ZIP…** to make its editable
copy. A bundle without editor metadata still uses **Create editable copy**.

### Change a placed faceplate

Select one editable container and open **Edit properties → ContainedType**.
Choose a captured type and review the change. To make another type available,
embed it through **Project → Faceplate registry…** first. The placement,
assignments and events stay in the source. Check that the new type supports
them before saving.

### Review changes on disk

Select **Disk…** in Edit for a full revision check. The button changes to
**Check disk…** when a background metadata check detects possible changes.
A clean project can reload the reviewed files and restore the active selection.
With applied edits, review the external changes and affected batches first.
You can also reach this dialog from **Check external changes… → Review overlaps…**.

For compatible property and geometry edits on the same screen, the dialog
shows changes by object. This includes uniquely named children of a single
unchanged group. Independent edits are retained. If another editor changed
the stacking order of siblings, the dialog flags it and keeps the disk order.
For a conflict, choose **Keep my edit** or **Keep disk version** and select
**Apply choices**.

The app rechecks the objects, stacking order and saved revision. If it cannot
reproduce the selected versions, the draft stays open. Changes to group
parents, names, faceplate types or companions can prevent this comparison.
Nested groups and batches with several targets can also require package
review. Export a separate ZIP before discarding work.

For changes that require package review, **Reapply independent edits** keeps disk versions of overlapping packages and
requires explicit confirmation before dropping any affected local batches from
the draft and recovery copy. Remaining edits must reproduce the same bytes.
The review cannot save files into the project sources. It resets the live link
and rebuilds undo from the retained edits. For total overlap, changed baselines
or uncertain dependencies, export the draft separately before discarding it.

### Work on an open draft from the local CLI

1. In Edit choose **Live link → Enable live link for 10 minutes** and then
   **Link on → Copy live key**. Anyone on this computer with the key can
   stage changes, including scripts. Use a trusted local shell and clear the
   clipboard after pasting. Keep the key out of command history and project files.
2. In Bash run the first line below, paste the key at the hidden prompt and
   press Return. Use your own project and batch paths.
3. Preview the changes, then omit `--dry-run` to stage the batch as one undo
   step. Review the draft in the desktop before saving or running any scripts.

```sh
read -rs DEIFINU_LIVE_LINK && export DEIFINU_LIVE_LINK
deifinu-cli edit apply Lab.deifinu --ops edits.json --live --dry-run
deifinu-cli edit apply Lab.deifinu --ops edits.json --live
unset DEIFINU_LIVE_LINK
```

To read the draft screen hash use `{"screen":"Main","operations":[]}` and
include the returned `expectHash` value on your next edit. Frames are limited
to 1 MiB and batches to 1,024 operations. The authenticated loopback link does
not encrypt local traffic. It rejects edits while the desktop is busy. A lost
reply can follow a successful edit. Inspect the draft before retrying. The CLI
never retries or falls back to writing files in live mode.

Pause, resume or disable the link from **Link on**. Saving, discarding,
reloading, switching projects or entering Simulate ends the session. A link
does not authorize running scripts or exporting changes to TIA Portal.

## Operate controls offline

In a bundle or under **Simulate** in a project, choose **Operate** to use the
controls without running project scripts. **Run…** adds script events after
you review and approve the code. **Inspect** stops either mode and clears local
control changes. Only the simulator receives input.

- Click a switch or press Space when it has focus. A direct, writable Boolean
  binding updates the simulated tag. An unbound switch keeps its own state.
  In Run, a committed transition can fire `StateChanged` even when another
  control or script changed the tag.
- Clicking a slider thumb leaves its value unchanged. Drag an unbound slider
  by its thumb or hold an arrow key to step through values. Home and End
  select the minimum and maximum. Click individual checkbox rows
  or use arrows and Space. Bound sliders and checkbox groups are read-only.
  Local control changes belong to that placement and reset on navigation.
- Click a writable I/O field. Enter a value using the project's language and
  format, then press Enter or **Apply input**. Escape cancels. Try **Script
  example**, click the setpoint and enter `21`. In an approved run, the
  `InputFinished` handler updates the readout. In Inspect you can change the
  same input without running a handler. A stale input needs to be reopened.
- **Write log** shows device tag changes. **Save scenario** retains explicit
  device and supported private faceplate inputs. Clock hands advance in Operate
  and Run. CLI images use the bundle capture time for repeatable output.

### Find and change simulated tags

Open **Tags**. Filter by table name, data type or full path, including a member
such as `Drive.Running` or `State[2]`. A device keeps its own inputs while you
visit screens on other devices. Duplicate paths within a device are unavailable.
**Where used** ends the script run and opens the device's reference list.

Enter a value and press Enter or leave the field. Escape cancels. Invalid input
leaves the previous value in use. Try `16#FF` for a byte, `T#1s250ms` for Time,
`LT#30ns` for LTime or `2024-02-29T12:00:00` for DTL. Exact 64-bit integers
are retained. **Reset** beside a tag restores its start value and removes the
input from future scenarios. **Reset group** covers writable descendants.
**System tags** shows the selected language and simulated name. Use **Simulated
user** to change an explicit identity. These inputs affect only the simulator.

**Write log** shows time, source, tag and before/after values for device writes.
Filter by text or choose **Show earlier writes** for the next 100. The newest
2,000 changes remain available until you open a new document. Script writes
stay out of saved inputs. Array and structure members in the panel do not grant
project scripts or I/O fields permission to write through structured bindings.

## Inspect the display

Use **View** in **Inspect** mode. **At rest** follows simulated visibility.
Choose **Outline hidden objects** to find hidden layers and items in the
object tree or on the canvas. Check a row to reveal it. A hidden parent still
hides its children. **Editor view** reveals objects hidden by dynamics while
preserving authored opacity. **Reset visibility** removes individual choices.
Changing the root screen also clears those choices.

**Stretch embedded screens** fits nested content to both axes. **Highlight
fallbacks** marks objects that rely on known neutral defaults or recovered
geometry. These markers are hints and do not track the origin of every property.
Use **Pause flashing** to hold the current phase. Custom rendering disables
direct field writes in Inspect. Operate, Edit and approved scripts always use
their ordinary layout and permissions.

Use **View → Problems & info…** to review render warnings. Follow a linked
warning to its object in the current screen. An issue without a unique target
remains available as text.

Choose **View → Compare screenshot…** to line up the current screen with a
local PNG, JPEG, BMP or WebP. The slider starts at 50%. Move it to 100% to
show just the reference behind the selection. Adjust **X** and **Y** in screen
pixels. **Remove screenshot** or a screen change clears it. The comparison
is private to Inspect and never appears in the exported PNG or project.
Files are limited to 32 MiB and 16 megapixels. The maximum side is 8,192
pixels or the GPU limit, whichever is smaller.

In Edit or Inspect, use Ctrl+scroll (Command+scroll on macOS) or pinch to
zoom at the pointer. Hold Space and drag to pan. **Fit** recenters the whole
screen and **100%** shows its design size.

**View → Theme** follows the system unless you choose Light or Dark.
The native preview stores the theme in `Deifinu/native-theme` and explicitly
saved script preferences in `Deifinu/native-checks.json` in your user settings
folder. Neither file contains project names, scripts or approvals. **View → Offline help…** searches this guide.
**System check** shows the local platform, editor and optional worker checks.
Choose **Copy diagnostics** to copy those checks and the version as JSON.
**View → About & licenses…** displays the app license. Choose **Dependency
notices** to search the packaged notices beside the executable.

The View menu also has panel toggles, screen update time,
bundle details, scenario descriptions, project checks, messages from the
current layout and a searchable file list. Text previews stop at 1 MiB.
**Export render model** writes a new JSON file up to 32 MiB with the active
scene's instance paths, bounds and evaluated properties. The native diagnostic
format is `deifinu.native-scene.1`. Treat it as private project data.
**Export PNG** uses the current display settings. Add `--model` to a CLI
`render` command to include the evaluated scene in the companion layout
report. The CLI evaluates the selected scenario without running scripts.

Unsupported objects, unresolved graphics and missing embedded targets get a
warning in the current layout. A missing optional image leaves the button
caption visible. Review the warnings before relying on the display. Changes
to the bounds of lines, polygons and ellipses made by approved scripts use
local coordinates and apply to the individual placement.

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
5. For a structured assignment, select an existing instance with a pinned
   definition. The inspector offers internal tags on the same device with
   matching ordered, public Bool and numeric members. Arrays, cycles, ambiguous
   declarations, protected fields and external PLC addresses stay blocked.
   This changes the source assignment. It grants no runtime write access.

### Interactive display behavior

Flashing uses independent 500, 1,000 and 2,000 ms half-cycles for supported
direct and converter bindings, including mounted windows and faceplates.
**Pause flashing** in Inspect holds those phases. Operate and approved runs
show the pressed button's alternate artwork and caption when available.

An approved script can override a supported dynamic property. The override
lasts until that binding produces a different value. A tag change that produces
the same converter result leaves the override in place. Each repeated
placement has separate values. Supported faceplate script properties include
localized captions and bounded read-only records. Unresolved declared
properties appear as undefined. These reads grant no new tag write access.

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
5. Choose **Open details**. Drag the title bar to reposition the popup.
   Close it using the screen's button to write `PopupWrites`, or use the
   title bar × to dismiss it. The caller resumes with its local state intact.
   A script can hide the close button. **Inspect** always exits the entire run.
6. **Problems** lists unsupported bindings and failures. Try **Endless loop** in
   the example to see a timeout disable the handler for the rest of the run.
   **Inspect** stops pending work and clears temporary item changes. **Reset**
   restores simulated tag inputs to their starting state.

Filter **Trace** and **Problems** by severity or search for a message, placement,
function or module. Select the handler to review its code. Trace keeps the last
2,000 messages in order. Problems groups repeated reports from the same source
and keeps up to 2,000 groups.

To inspect script usage without running a handler, choose **Scripts → API
inventory**. Review counts by module and function, including initialization
code. In Inspect, follow an available binding link to its object. Choose
**Export API inventory…** to save a JSON summary outside the open project.
The report omits source text and private project names. Computed calls can
be missed. Large or unsupported modules may be skipped. Review warnings
before interpreting counts.

Supported scripts can read and write simulated tags, update selected item
properties, raise declared faceplate events, navigate and schedule callbacks.
Handlers run in a separate process with a two-second watchdog and a restricted
in-memory module loader. The project API has no access to the filesystem,
network, PLC or TIA. These limits reduce risk but do not make unknown code safe.
See the [isolation details](../docs/architecture.md#native-rust-migration).

A script can read a complete device structure as a detached snapshot. Editing
that copy cannot change the tag. Write individual supported scalar members
instead. A changed leaf also notifies handlers watching its parent structures.
Whole arrays, incomplete structures and whole-record writes are unavailable.
A named, unprotected group can expose properties even when the export gives
it no bounding box. Moving the group moves its contents. A structural group
cannot receive focus.

### Navigation and event behavior

A popup can use the path of an operable mounted window in the calling scene.
Relative paths are resolved at that placement. Within a popup, `ChangeScreen`
with `~`, `~/` or `.` replaces its content. An empty path or `//` targets the
underlying root. The new backdrop appears while the popup is open. The root
handles unloading when it resumes. By default only the top popup processes events and
timers. A close waits for pending effects. Programmatic focus changes dispatch
activation and deactivation events. Canceling a touch releases the control
without a tap. Keyboard events use the modifiers held at release.

A handler can request several compatible popup operations. The simulator
checks up to 64 requests in order and permits at most four open popups.
Use the **Popup** list to switch between siblings opened together by that
handler at the same parent. A path can close or toggle a sibling. Each
placement keeps its own state.
Mixed requests that would change the caller partway through may be refused.

For a run with several interactive windows, select **Allow switching between
open popups and the main screen** in the script review. Select a window from
the list or click its exposed area to activate it. The first click activates
the window. Click again to use a control. By default, scripts on inactive
screens pause. Watched values are checked again on activation.

Optionally select **Run timers and triggers on inactive screens** before
starting that run. Scripts still run one call at a time. An inactive screen
can change shared simulated tags and its own items. Navigation, focus changes,
language changes and login requests require the active screen. **Inspect**
stops the entire run.

The renderer applies opacity to complete groups, windows and faceplates.
Compiled faceplate list references use their own definition. Contested
graphic aliases stay unresolved. The language selector, simulated language
tag and script context use Windows language IDs. An unknown culture has ID
4096. Scripts can switch only to a single available culture with a known ID.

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

## Include compiled resources from an offline export

Select the screens for one device in a folder-backed **VCI workspace**.
Expand **Include Saved resources** and choose the matching `I/<id>/Saved`
folder. Check the path, device, compile time and warnings. Confirm the pair
only if you know the sources belong together. Shared screen names do not
establish freshness. Use **Clear** to build from VCI alone.

```sh
deifinu-cli vci bundle Export Example.deifinu --zip --compiled Project/IM/HMI/I/1/Saved --confirm-unverified-compiled
```

A successful export may include neutral PNG and SVG graphics, localized text
and graphic lists, and decoded faceplates. Review warnings about unsupported
definitions. Missing required graphic or list bindings block publication.
Select a new destination outside both inputs. If the compile changes, inspect
the folder again. This path is unavailable during a live memory capture.

To retain definitions, open **Project → Faceplate registry…**. Choose a
dedicated registry outside the compiled project, then review the Saved folder.
Review dependencies, differences and any skipped definitions before adding
entries. The CLI exposes the same separate review and registration steps.

```sh
deifinu-cli faceplates inspect Library Project/IM/HMI/I/1/Saved --type Outer_V_1_0
deifinu-cli faceplates register Library Project/IM/HMI/I/1/Saved --type Outer_V_1_0 --review TOKEN
```

Replace `TOKEN` with the value from inspection. Omit `--type` on both commands
to review all types. A new compile, type selection, destination or registry
revision requires another review. The exported bundle remains self-contained.

## Compare a project with an exported device

Open a saved editable project. Open **VCI workspace** and select a fresh export
in a separate folder. Under **Compare with open project**, choose the exact
device path and select **Compare screens**. The report covers the selected
device regardless of the checkboxes used for preview. It compares retained
screens with their originals and the exported screen, text library, font
library and two script modules. Expand a row to inspect changes. A changed
target, a missing baseline or ambiguous identity can block comparison.

The CLI command is `deifinu-cli tia readiness Check.deifinu --workspace Export --device Device`.
For a PC station, use the device and software path, such as `Station/Display`.
Exit code 1 indicates a blocked comparison or failure. A successful comparison
does not approve an import. Check tags, global scripts, other resources and the
live target separately. The report cannot change the project or TIA Portal.

### Prepare a manual SIMATIC SD handoff

1. Save your edits. In Edit, open a complete, fresh **VCI workspace** export
   outside the editable project. Select the intended device and choose
   **Review SIMATIC SD handoff…**. This reviews the device regardless of any
   screen selection used for preview. A live memory capture cannot be used.
2. Check each proposed package and its backup. Click a file to read its first
   1 MiB. Resolve any blockers and check dependencies in the intended project.
   Approve each replacement or merge individually. Only changed supported
   internal tags are included in a merge. Unrelated target rows stay in place.
3. Confirm that the target export is complete and fresh. Choose a new folder
   outside both inputs, with an existing parent. **Approve export** rechecks
   both inputs and creates the folder. It contains a native plan, approved
   packages, original packages where present, instructions and an empty
   workspace folder. Keep these files private. No import has taken place.
4. Keep this review open. Follow `instructions.txt` manually with a disposable
   TIA project. Capture a new export from the same device to a separate
   folder. Choose **Compare fresh export after import**. Check any differences
   before saving in TIA. Closing the review ends that comparison session.
   A comparison checks supported screen semantics, tag rows and global module
   pairs. It cannot certify compilation, runtime behavior or completeness of
   the target export.

The native handoff format is `deifinu.native-handoff.1`. Its plan cannot
authorize the Windows app or the Openness worker to make a direct import.

## Read from an open TIA Portal project

This preview path needs validation on Windows x64 with TIA Portal V21.1,
Openness permissions and .NET Framework 4.8. Place the original verified
`worker/` folder beside the executables. Its files must match
[worker.lock](../worker.lock). Only this worker loads Siemens Openness.
Run `deifinu-cli doctor` to check the files without attaching.

1. Open a disposable project in TIA Portal. In the native app choose **Project
   → Read from TIA Portal… → List running portals**. Verify the process ID and
   project path before choosing **Inspect devices**. Respond to any Openness
   access prompt in Portal.
2. Select the exact device and software. Leave **Include matching Saved
   resources** checked for automatic faceplates, images and text and graphic
   lists. **Read entire HMI** requests all screens, tag tables and global
   scripts. This can take several minutes.
   **Cancel read** requests a stop and discards late results. Wait for the
   worker to close before exiting.
3. Look for **Matched Saved** and check the device, catalog counts and
   compile time if present. The counts describe the available catalog.
   **Select screens…** builds a preview or export for your selection and
   its dependencies. If an editable project is
   already open, compare the captured workspace with it before replacing it.
   Project scripts still require the separate Run review.

The reader looks under the attached project's `IM/HMI/I/<number>/Saved`.
It checks the project name, unique HMI software and screen catalog. A match
can still be out of date. Only the last saved compile is used, even if Portal
has unsaved changes. For current faceplates, compile the device and save the
project in Portal before reading. Repeated placements share an exact version
of the definition and keep separate instance state. Registry choices still apply.

If you see **VCI only**, check the reason before diagnosing missing faceplates.
A missing, inaccessible or ambiguous compile leaves the screens available
without Saved resources. You can also clear the checkbox for a VCI-only read.
If a matched input changes or a required graphic or list is missing, the
operation stops. Correct the compile and read again. You can still
[confirm a separate offline pair](#include-compiled-resources-from-an-offline-export).

For automation, use `deifinu-cli worker list-portals`, then
`deifinu-cli live devices --pid PID --json`. Supply the exact returned values
to `deifinu-cli live capture --pid PID --project PATH --device DEVICE --software SOFTWARE --output Capture.deifinu`.
Choose a new ZIP path outside the TIA project. Optional `--screen` filters
the resulting bundle after the full read. Repeat it for multiple roots.
`--registry` resolves faceplates from an existing local registry.
`--vci-only` skips automatic Saved discovery. With `--json`, check
`compiled.identity` for `verified` and `compiled.freshness` for `unverified`.
A null `compiled` entry comes with a reason in `warnings`. Treat captures
and diagnostics as private project data.

The reader rejects ambiguous screen names, incomplete exports and mismatched
manifests. It accepts at most 8,192 files, 32 MiB per file and 64 MiB total.
Saved resources have a separate 128 MiB input budget. The reader cannot
compile or save the Portal project or send edits back. A successful synthetic test does not verify Openness or
the resulting display on a panel. Follow the [live verification checklist](VERIFY-TIA.md)
with a disposable project.

## Migration boundaries

- The native renderer supports a subset of controls, faceplates, tag bindings,
  converters and expressions. The viewer follows up to eight levels of nested
  windows and faceplates. Device input requires an unambiguous supported direct binding. Compiled
  faceplate input is limited to supported direct private fields. Structured
  assignments are available only for verified member trees in the editor. Fonts depend on the machine. Check results in the target Runtime
  before deployment.
- Script simulation supports a subset of Unified. Up to four popups
  can open above the original screen. Popup switching and inactive timers
  require separate opt-ins. Arbitrary cross-popup targeting is unavailable.
  Only verified same-device window targets, declared faceplate
  events and supported property writes are available. Promises must settle
  during the current turn.
  Use the web editor for full JavaScript language service features. Server operations
  cannot run in the simulator.
- Use the existing Windows app for direct, human-approved TIA imports. The Rust preview is read-only toward Portal.
- The standalone browser viewer still uses React. Automatic updates and
  signed Windows release packaging remain with the existing app.

See [CONTRIBUTING.md](../CONTRIBUTING.md#native-rust-preview) for verification.
