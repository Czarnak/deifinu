# Deifinu guide

From the startup menu, choose **Open example** and select the **Dynamics** screen. Change
**Scenario** from **All OK** to **Faulted** to see how tag values change the display. The desktop
example works offline without Siemens software or project files.

Use the **Edit** and **Simulate** switcher in the top bar to move between inspecting/simulating
and editing on the same screen. Use the left activity rail to switch between **Canvas**,
**Global scripts**, **Internal tags**, **TIA Portal & VCI**, **Problems & Info**, and the
**Faceplate registry**, and open **Menu** at the top left at any time to open, save, or switch
projects without losing your place.

**Save scenario** keeps values you enter explicitly, including `false` and `0` on device and
faceplate tags. When a scenario omits a tag, Deifinu restores its start value. A configured
start or an explicit value can run a tag trigger on load. A tag with only an implicit default
waits for input. **Reset to start values** clears the scenario inputs.

The **Write log** keeps the latest 2,000 value changes. It shows the newest 100 first.
Choose **Show earlier writes** to see more. Older entries expire without changing tag
values or saved scenarios.

If tag writes keep triggering other scripts, Deifinu returns to **Inspect** after 256
calls in one chain. This can also stop a longer finite chain. The last values stay visible.
Review the **Write log** and the script problem, then adjust the tags or choose
**Reset to start values**. Choose **Run** to start a fresh worker. If the same writes
repeat, correct the scripts before running them again.

- [Install, update and remove Deifinu](installation.md)
- [Try the built-in example](installation.md#try-the-built-in-example)
- [Open bundles and compiled captures offline](installation.md#open-a-bundle-offline)
- [Review and register compiled faceplates](troubleshooting.md#review-and-register-compiled-faceplates)
- [Edit WinCC Unified projects in the desktop app](screen-editor.md)
- [Write and check Unified JavaScript](scripts.md)
- [Unified API reference](script-reference.md)
- [Script diagnostic reference](script-diagnostics.md)
- [Edit WinCC Unified screens with the CLI](screen-editor-cli.md)
- [Troubleshooting](troubleshooting.md)

## Native Rust preview

The [native preview](https://github.com/Czarnak/deifinu/blob/main/rust/README.md) builds with Rust and a C toolchain. Both the desktop
and CLI use the Rust editor. The desktop starts with the example already open. Choose **Dynamics** and switch
the scenario to **Faulted**. Select an object to inspect its bindings or use **Tags**
to change a simulated value. **Open folder** and **Open ZIP** load your own bundles.

Hold a button in **Operate** or an approved **Run** to see its alternate
caption or graphic. A temporary script override ends when the underlying
binding produces a different value. In **Inspect** use **View → Pause flashing**
to freeze the active flash rates.

Choose **View → Theme** to follow the system or remember Light or Dark.
**View → Offline help…** searches the native guide. **System check** shows
local prerequisites. **Copy diagnostics** copies the version and those checks
as JSON. Find packaged dependency notices in **View → About & licenses…**.

Use **View → Outline hidden objects** in **Inspect** to reveal hidden items.
The checkboxes in **Objects** affect the current preview only. Open **View →
Problems & info** to review project checks, browse retained files, or read the
bundle summary. Select a linked rendering problem to find the affected
placement, including inside a repeated window. **Export render model** creates a private diagnostic JSON file.

To replace a faceplate in Edit, select one container and open **Edit
properties → ContainedType**. Choose a type already captured in the project.
Review its interfaces and events for compatibility before saving.

To compare with a reference image, choose **View → Compare screenshot…**.
Adjust the blend and the X and Y offsets. The screenshot stays out of exports.
Click **Remove screenshot** when finished. In Edit or Inspect, hold Space and
drag to pan. Use Ctrl+scroll or pinch to zoom at the pointer.

To include compiled resources with a folder export, open **VCI workspace**,
select screens from one device and expand **Include Saved resources**.
Choose the matching `I/<id>/Saved` folder. Check the details before confirming
the pair. The app cannot verify freshness. **Clear** removes the selection.
To keep compiled faceplates in a local library, review the same folder in
**Project → Faceplate registry…** before adding definitions.

With a saved project open, select **VCI workspace** and choose a fresh
export in a separate folder. Choose a device under **Compare with open
project** and click **Compare screens**. Expand a screen to see edits and
changes in the export. This comparison alone cannot authorize an import.

For a manual SIMATIC SD handoff, save the project, open a complete, fresh
export as a VCI workspace and select the target device. Choose **Review
SIMATIC SD handoff…**. Confirm each replacement or merge and the freshness
of the export. **Approve export** writes a new folder for manual use. Keep the
review open to compare a fresh export afterward. See the [handoff guide](https://github.com/Czarnak/deifinu/blob/main/rust/README.md#prepare-a-manual-simatic-sd-handoff)
for the scope of these checks.

The Windows x64 preview also offers **Project → Read from TIA Portal…**.
It needs the pinned worker, TIA Portal V21.1 and Openness permissions.
Verify the process and path before choosing **Inspect devices**. Select
the exact device and software. Leave **Include matching Saved resources**
checked to find compiled faceplates, images and lists automatically.
**Read entire HMI** reads all screens, tags and scripts. Use **Cancel read**
to stop. After the worker detaches, check the matched device and compile
time if available. A **VCI only** warning means the capture has no compiled
resources. For the latest faceplate versions, compile and save the HMI in
Portal before reading it again. Choose **Select screens…** for preview,
comparison or export. This path still needs live validation. See the [native guide](https://github.com/Czarnak/deifinu/blob/main/rust/README.md#read-from-an-open-tia-portal-project)
for setup and limits.

Choose **Operate** to use switches, unbound sliders and checkbox rows with
scripts off. Drag a slider by its thumb or hold an arrow key to step through
values. Clicking the thumb alone preserves fractional values. Click an editable
I/O field, enter a value in the displayed format and press Enter. Escape cancels.
**Inspect** clears local control state. **Reset** restores initial tag values.
In a project, use **Simulate** first to see these controls.

Open **Tags** and filter by table, tag path or type. Expand structures and arrays
to edit individual members. Enter commits a value, Escape cancels, and moving
focus commits valid text. **Reset** next to a tag removes its explicit input.
**Reset group** does this for the writable members of that group. **Where used**
opens references on that device and stops any running scripts. Use **Write log**
to filter changes by source, tag or value and **Show earlier writes** to page back.

Choose **Script example → Run…** to see which handlers are bound. Follow a function
link to review its code or select a module to read it. Choose **Keep Inspect** to leave
scripts off. Only choose **Allow scripts** for code you trust. Try **Press and hold**
and watch `Pressed` in **Tags**. Open **Trace** for messages or **Problems** for
unsupported features and timeouts. **Inspect** stops the simulation and clears
temporary item changes. Approval expires when you stop or open another document.

Open **Scripts → API inventory** to review API usage without running code.
Check counts and simulation coverage by function. In Inspect, follow an
available target link to its object. Choose **Export API inventory…** to save
a local JSON summary. Static checks can miss computed calls.

Filter **Trace** and **Problems** by severity or search for a message, placement,
function or module. Select the handler to review its code. Trace keeps the last
2,000 messages in order. Problems groups repeated reports from the same source
and keeps up to 2,000 groups.

In the script example, choose **Switch display** in the lower left window. The
window to its right should show **Details ready**. Try the two **Toggle bit**
buttons and compare their independent counts in **Trace**. Choose **Open details**
and drag the title bar. By default the screen underneath pauses. Close the popup to resume
where you left off. If a script hides the close button, **Inspect** still stops
all scripts and returns to the underlying screen. Within a popup, a script can
use `~` to change the popup screen or `//` to change the underlying root.
If a handler opened several popups at the same parent, use **Popup** to
switch between them. A close waits for pending changes.
**Tags → System tags** shows the language and its Windows ID.

To work with several windows, select **Allow switching between open popups
and the main screen** when reviewing a run. Click an exposed area once to
activate that window or choose it from the list. Click again to use a control.
To keep simulated values changing behind a popup, also select **Run timers
and triggers on inactive screens**. Background scripts can change simulated
tags and their own controls. Only the active screen can navigate, move focus,
change language or request login. Both options start off.

Scripts can move a named group and read complete device structures. Changing
a copy of a structure has no effect on the simulator. Write a supported
scalar member to update its value and notify handlers watching the structure.

In **Inspect**, click a nested control or expand its window in **Objects**.
Follow the links in the inspector to select a parent. **Open owning screen**
opens a nested screen directly. For a faceplate, expand **Local tags** to see
the values for that placement. Choose **Edit local inputs…**, check a private
tag, enter its value and choose **Apply inputs**. **Save scenario** includes
these inputs. Uncheck a tag to restore its start value. A changed screen or
faceplate can invalidate a scenario. Check **Problems** if it was skipped.

To edit a V21.1 bundle with retained sources, choose **Project → Create editable copy…**
and give it a new folder name ending in `.deifinu`. You can also create an empty project
or start from VCI. In **Edit**, choose **New screen…** if needed, then select
**Check changes → Apply to draft**. Search **Toolbox** and click the canvas to
place an object. Placement, moving, resizing and arranging update the draft
immediately. Release the pointer or arrow keys to finish one undo step.
Use **Apply to draft** once for ordinary object fields. The editor still checks
each edit, and **Save project…** reviews the changes together.

In **Edit**, each faceplate and screen window appears once in **Objects**.
Drag anywhere inside it to move the placement. To examine its internal
controls, switch to **Simulate → Inspect**.

Shift-click objects on the canvas or in **Objects** to select several. **Arrange**
aligns them to the first object or groups adjacent objects. Use **Layers** to
move them to a different layer. **Selection → Duplicate series…** previews
numbered copies and tag changes. **Shared properties** applies a common value
to several selected objects. Edit coordinates in the point table for lines,
polylines and polygons. Add or remove points on supported paths.
**Tag and list bindings** offers supported bits, color ranges and resource lists.
In **Global scripts**, review module and function renames or delete a local
module after applying or discarding open script drafts.
 Select an object to use **Edit properties**,
**Text and fonts**, **Events** or **Bind tag** where supported.
For a faceplate input, select its container on the owning screen, expand
**Edit interface**, choose a supported member and select **Review assignment…**.
With a pinned structured interface, choose an internal tag with matching
members on that device. The compiled definition stays read-only. This
assignment does not enable structure writes in simulation.
Use **Project → Global scripts** for
shared modules. While editing JavaScript, choose **Complete** or press Ctrl+Space
to see suggestions for the current device. Use the arrows and Enter to insert
one. The editor highlights the current argument in a call and accounts for
names declared in a nested scope. Follow a syntax issue or reference to go to its location in the draft.

Open **Checks** to select a profile and filter script advice. Expand a rule
to see an example and a correction. Choose **Save settings** to remember
your choices locally. Syntax errors and **Check changes** remain active.
Draft dependency warnings refer to the applied code that would run.

Choose **Keep for later** in a script editor and **Project → Script drafts**
to return to the draft. These in-memory scripts stay outside saves and recovery
until you apply them. Review source conflicts before checking and applying the
script. F1 opens API help, F12 follows a reference and Ctrl+. opens diagnostics.
For a directly imported function, F12 can show the applied definition and a
read-only preview of a kept draft for the same module. Both retained files
must still match. Property diagnostics point to mismatched conditional branches.

Use **Project → Project name…** to edit the display name. To enter several
internal tags, use **Paste from Excel** in the table editor. Review the
tab-separated names, types, initial values and comments before applying them.

Choose **Project → Project references…** to search for uses of a tag, screen,
script or faceplate in a bundle or draft. Jump to the owning object or view
the source. Dynamic names may remain unresolved.

In **Project → Faceplate registry…**, open a dedicated registry folder. Review
a decoded capture before adding definitions. For conflicting versions, select
the desired hash and save a preference. With a saved project in Edit, select
**Embed in project…**. Review affected containers and graphics before choosing
**Embed and save**. This saves immediately and supports **Undo last save**.

Choose **Simulate** to inspect the draft. Scripts require a fresh review before
running. Return to **Edit** for **Undo** and **Redo**. **Save project…** reviews
the applied changes together. **Project → Undo last save** reverts one saved
transaction. **Save changes** is also available for a single checked edit when
there is no pending draft. The native preview cannot import changes into TIA Portal.

If another tool changed a different file while the draft is open, use
**Save project… → Check external changes…**. Review the files and choose
**Reapply draft** if available. Inspect the new preview before saving. Overlapping
edits can be reviewed using **Review overlaps…** or **Disk…**. Where individual
objects can be identified, choose **Keep my edit** or **Keep disk version**,
then **Apply choices**. This includes uniquely named children of an unchanged
group. If the stacking order changed only on disk, the dialog flags the change
and keeps that order. Review the draft before saving. Unsupported conflicts
stay blocked. Reapplying clears redo history.

**Close and keep draft** stores applied edits for review when you next open the
same folder. Keep `.editor/native-draft.json` private. If saved files changed,
the desktop will flag a conflict. To keep a separate editable copy of an open
draft, choose **Project → Export project ZIP…**. The archive includes the
original sources and excludes recovery and undo history. Choose **Project →
Open project ZIP…** and select a new `.deifinu` folder to continue editing.
If you used **Open ZIP** to inspect the archive first, choose **Project →
Edit opened project ZIP…** while it is open.

Use **Disk…** in Edit to review external changes, or **Check disk…** when a
change is detected. You can reload a clean project or review independent draft
edits to reapply. Confirm explicitly before dropping any overlapping batches.
Export a separate ZIP first if you need to keep them.

For local CLI collaboration use **Live link** in Edit. The temporary key
allows staging edits, including scripts. Keep it private and review changes
before saving. See the [link instructions](https://github.com/Czarnak/deifinu/blob/main/rust/README.md#work-on-an-open-draft-from-the-local-cli).
