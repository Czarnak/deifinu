# Edit WinCC Unified projects in the desktop app

Deifinu edits the retained SIMATIC SD files in a `.deifinu` project. You can build and run a draft
locally before reviewing what to import into TIA Portal. The editor targets WinCC Unified PC Runtime
in TIA Portal V21.1.

## Open and edit a project

1. From the startup menu (or **Menu** at the top left during work), choose **Open project** for
   an editable `.deifinu` folder, **New project** to start with an empty folder, or **New project
   from bundle** to make an editable copy of a retained bundle. You can also open a V21.1 bundle
   with retained SIMATIC SD sources or the built-in example and switch to **Edit** for a draft copy.
   Start from a current TIA capture when you need its device, screens, tags or other resources.
2. Select a screen or choose **New screen**. Widen the window if the editor asks for more room.
   Pick an object type to place on the canvas. Select an object to edit its position, size,
   properties, localized text, bindings or events. Use **Delete** (or **Delete selected**) to
   remove an item and the rename button in the inspector header to rename it. Use the left
   activity rail to open **Global scripts** and **Internal tags** for the selected HMI device.
3. Switch the top-bar mode toggle to **Simulate** to exercise the screen in the simulator. Check
   **Problems & Info** on the activity rail before exporting. Use **Undo** to reverse the last
   draft edit and **Save** to write the draft to your `.deifinu` folder. If the app offers
   **Restore draft** after an interruption, check that you reopened the same project revision
   before restoring it.

In Deifinu Web, choose **Download project ZIP** to keep an editable copy. Chrome and Edge also
offer **Open project for in-place saving** for folders. Download a ZIP when the browser asks for
one after a rename or removal. Open the resulting project in the desktop app to approve an import.

The [script editor](scripts.md) keeps each open script in memory until you apply or discard it.
Use **Script drafts** to review them before saving. Project recovery covers applied changes only.

### Place objects outside the screen

The configured screen occupies the middle of a fixed 3 × 3 workspace. Its top left stays at
`(0, 0)`. You have one screen width to either side and one screen height above and below.
For a 1920 × 1080 screen, the outer edges are X = −1920 and 3840, Y = −1080 and 2160.
The whole object must fit, including rotated corners and group members. Edges can sit flush.

- Use **Center screen** to fit the screen or **Center workspace** to see all nine areas.
  Roll the wheel over the point you want to zoom around. **100%** restores actual size.
- Hold `Space` and drag on the canvas or drag with the middle mouse button to pan. During
  placement from the toolbox, a move, a resize or a point edit, hold the pointer near a
  viewport edge or corner to pan automatically.
- Drag a component into the margin. Hold `Alt` to bypass **Snap**. The editor limits the
  drag at the outer edge. **Components → Place at exact X, Y** accepts negative coordinates
  and rejects a position that would put any part outside the workspace.

In **Simulate**, the screen edge clips only the part that crosses it. For example, a rectangle
at Y = 5 with height 476 on a 480 px screen loses its bottom pixel. A fully off-screen object
can still [monitor a tag while its screen is loaded](scripts.md#inspect-an-off-screen-monitor).

### Review screen boundaries

Open **Screens & Objects** and filter **Objects** by boundary state. Select an item and use
**Show selected** to bring it into view. Turn on **Boundary overlay** to outline affected
objects and shade the clipped portion. **Problems & Info → Screen boundaries** groups the
findings by screen. Use **Show on canvas** there to inspect a particular item.

| State | Meaning | Action |
| --- | --- | --- |
| **Clipped** | A warning shows how far the object crosses each screen edge. | Check the visible part or choose **Move inside screen**. |
| **Off-screen** | An information entry marks an object entirely outside the screen. | Leave an intentional monitor in place or choose **Move inside screen**. |
| **Outside workspace** | A warning marks an object beyond the outer limit, for example in an older project. | Select it in the list and choose **Move inside workspace**. |

These findings are advisory. In the inspector, check the proposed position and local shift
before moving. The move preserves size, ignores grid snapping and takes one **Undo** to reverse.
If Deifinu cannot move the item safely, check for an ambiguous name, a dynamic position,
incomplete geometry or an object larger than the target area.

### Review adjustments to a new editable copy

Creating an editable copy from a bundle in the desktop app or Deifinu Web moves objects
beyond the outer limit just far enough to fit. Groups move as units. Objects already inside
the workspace keep their coordinates, even if they cross the screen edge. If a required move
cannot be verified, creation stops. Check the named screen and object in the source.

Choose **Review adjustments** and expand **Import adjustments** under **Screen boundaries**.
Compare the old and new bounds and check for objects that entered the screen or may now overlap.
This report is available when you create the copy. Reopening an editable folder or ZIP keeps
the saved positions without running the adjustments again. The original bundle and the project's
source baseline stay intact. Review the [project diff](screen-editor-cli.md#read-and-edit)
before a TIA handoff. **Undo** covers later edits only.

### Display a screen in a screen window

1. In **Edit**, add a **Screen window** from **Containers** or select one on the canvas.
2. Choose a **Target screen** at the top of the object inspector, above the tabs. The list shows
   other screens on the same HMI device. If there are none, choose **New screen**, create one,
   then return to the original screen and select the window again.
3. The window shows the selected screen immediately. Use **Undo** to reverse the assignment
   or **Save** to keep it in your project.

If a dynamic binding controls the window's screen, the inspector shows a message in place of
the picker.

### Assign an event to an object

1. In **Edit screens**, select one object on the canvas or in the object list. For a grouped
   rectangle, select the rectangle inside the group. A group itself cannot receive an event.
   A checkbox group is an interactive control and has its own events.
2. Open **Events** and choose an **Event** available for that object. For example, choose
   `Tapped` on a rectangle or `StateChanged` on a toggle switch. Select the **Action**, then
   choose **Apply event** and **Save project**.
3. Reopen the project and [exercise the handler in Run](scripts.md#test-an-event-in-run).
   Confirm the same object and event still have the expected action.

The editor can assign events to 23 additional types already present on a screen, including
circular arcs, alarm controls and trend controls. These types remain locked for creation,
movement and other edits. Select them from the object list if their full appearance is unavailable.
For a faceplate, the event list depends on the [captured type and version](scripts.md#faceplate-events).

### Keyboard controls

| Task | Keys |
| --- | --- |
| Reach a field or control | `Tab` or `Shift` + `Tab` |
| Activate a focused control | `Enter` or `Space` |
| Place an object without a mouse | Focus a component and press `Enter` to arm it. Press `Enter` again to place it at the screen center. |
| Cancel armed placement or an active drag | `Esc` |
| Move the selected object with the canvas focused | Arrow keys for one pixel, or `Shift` + arrow for one grid step |
| Resize the selected object with the canvas focused | `Ctrl` + arrow |

## Working with an agent

### Changes saved to the project folder

The desktop editor watches the open project folder. A CLI save refreshes the editor after you
finish dragging or leave the active input. Check **Agent changes loaded from disk** for affected
paths and look for **Agent edit** beside affected screens and identified objects. The app combines
unsaved changes to different objects when it can identify them safely.

When both sides edit the same object, **Resolve changes on disk** asks which version to keep.
For ambiguous changes such as two different names for one object, the choice covers the whole
screen and its associated files, including its event and trigger modules. **Keep my edit** replaces
all disk edits to that package when you save. **Keep disk version** discards your edits to that
package, including edits to other objects on the screen. Check the scope of each choice, then
choose **Apply choices**. Saving waits for the choices. Undo stops before a conflicting rename.
If you keep your package, you can still undo a later property edit to an unchanged object when
that edit can be reversed independently.

The browser checks an editable folder for changes when applying script edits. If **Save project**
detects a stale folder, use **Download project ZIP** to keep your draft, then reopen the folder to
review the latest disk version. Downloading a ZIP leaves the original folder untouched.
If the folder changes while the editor is recovering a draft, download your local ZIP before
choosing **Reopen project** and selecting that same folder. This recovery ZIP includes only applied
changes. Unapplied scripts remain in memory until you resolve them.

Use one writer at a time when saving to a browser folder. If a save fails, the browser tries to
restore files whose contents still match what it wrote. Another writer can change a file between
the final check and closing the write or removing a new file. If Deifinu lists files to check,
choose **Download project ZIP** to keep your draft, then reopen the folder and review those files.

### Recover after saving in the desktop app

If you see **Project saved** and the preview is unavailable, the desktop app has confirmed the
write. Choose **Refresh preview**. This checks for newer files and reads the project again without
repeating the save. Editing resumes when the preview is ready.

If the desktop app could not confirm a save, reload or close, choose **Reopen project** and select the
same project folder. The editor pauses writes while the result is unknown. If the files match
your intended changes, the editor reports that they were saved. If the original files remain,
choose **Restore draft**. A different revision needs review. Keep the recovery copy until you have
checked that revision. Canceling the picker or selecting a different folder preserves the draft.
If you close the editor while the result is unknown, select the same folder when prompted so the
desktop app can close its current session. Closing keeps the recovery copy. If you have unapplied
scripts, reopen the folder before deciding what to do with those scripts.

Use **Retry cleanup** if the old recovery copy remains or the desktop close warning could not be
updated. This retries only the unfinished steps. It leaves a newer recovery copy from another
window in place. Unapplied script drafts stay in memory and need a separate decision before closing.

### Live link

The live link starts off. Open the editable project and choose **Enable live link** to let a CLI
running as your Windows user send batches to its draft. Use **Pause live link** to stop accepting
batches, **Resume live link** to accept them again, or **Disable live link** to close the connection.
**Undo** reverses the latest accepted batch in one step. Use **Save project** to write the result
to disk. [Live CLI syntax](screen-editor-cli.md#edit-the-open-desktop-project).

The CLI can use `expectHash` to check the open draft's screen YAML, text and font libraries, and
event and trigger modules. If a checked file changes, the batch returns `stale_hash` and leaves
the draft untouched. Review the changes together before retrying. An empty live batch reads
the draft's current hash. Project inspection reads the last saved files.

When a script or its binding changes through the CLI or on disk, **Run** can ask you to review
the change. Check the before and after text and choose **Allow scripts** if you want to run the
reviewed sources and bindings. The app asks again if they change. Import approval is a separate
action in the desktop app.

## Import into TIA Portal

Save the Deifinu project and use **Export to TIA**. Read the plan and resolve any blocking issues
before approval. Confirm each existing screen or script that will be replaced and each tag table
that will receive changes. After approval, verify the import before saving the TIA project.

### Direct import

1. Open and save the intended project in TIA Portal V21.1. In the Deifinu viewer, use **Read from
   TIA Portal** to attach to that project. Return to the editor and select **Choose attached TIA
   device**, select the WinCC Unified PC Runtime device under **Live TIA device**, then choose
   **Review direct import**. Deifinu reads the current target for review.
2. Confirm you have saved the target project, choose each replacement or merge, and enter a
   **New backup folder** outside the TIA project and other input folders. Select **Approve direct
   import**. If TIA Portal displays an Openness dialog for the worker, verify the request and accept
   it to allow the operation.
3. Before writing, Deifinu rechecks the target under exclusive access, validates every screen and
   staged package, and confirms the backup. It imports internal tag tables,
   global scripts and screens in that order, one item at a time, and compares a fresh export after
   each item. It stops at the first error. After an attempt that reached the backup step, check
   `direct-result.json` for completed, failed and unstarted items. Earlier items can still be
   present, and the failed item may have changed before its readback failed. Deifinu leaves the
   project unsaved.

The report identifies the approved `plan.json` by its plan ID and digest. The initial review ID
can differ after you choose replacements. A failed readback leaves the item's state uncertain.
If the worker cannot confirm release or the outcome of an import is uncertain, Deifinu blocks
further work on that attachment. Compare the project with the backup in TIA Portal and reconcile
any partial changes. Disconnect and attach again before preparing another review. If the connection
was lost or disconnection fails, close and reopen Deifinu. Confirm that TIA Portal has released
exclusive access before you attach again. If the result file could not be written, keep the
on-screen status alongside the backup.

If the comparison reports an added or changed translation, inspect the imported object's
text in that language before retrying. TIA can insert a default label when a screen omits
a project language. Check [new labels](screen-editor-cli.md#read-and-edit) in each target
language before import.

| Content | Supported direct routes |
| --- | --- |
| Screens | Create or replace at the Screens root. Create in one existing named screen group. |
| Global scripts | Create or replace at the Scripts root. |
| Internal tag tables | Create or merge at the HMI tags root. Create in one existing named tag-table group. |

Use the SIMATIC SD handoff when the plan excludes an item from direct import, including a grouped
replacement or a nested group. Direct import requires an unchanged, saved target. Conflicting
names or unsupported export content can block approval. Prepare a new plan if you refresh the target.

### SIMATIC SD handoff

1. Export a complete, fresh copy of the intended device from TIA Portal. In Deifinu, use **Choose
   fresh target export**, select the **Target HMI device**, and open **Review import plan**.
2. Confirm that the export is complete and fresh. Review the items, choose each replacement or
   merge, and set a **New export folder**. Select **Approve export**.
3. Follow `instructions.txt` in the new folder. It tells you how to create a fresh VCI workspace,
   map existing items and import the approved packages. Export the imported items from the same
   device and use **Compare fresh export after import**. Check any differences before you save
   in TIA Portal.

The comparison reads JavaScript without running it. It can match a renumbered handler when the
same events or properties still share that function and all direct calls follow the rename. A
stale call, ambiguous binding or change to an observable name can prevent verification. Check
the screen's event and trigger modules against the approved copies before saving.

### Discard or restore an import

If the import is still unsaved, close the TIA project without saving and reopen the saved version.
After saving, use `instructions.txt` and the original packages in the backup to restore a replaced
screen or script. Back up the current TIA project, then export the exact item to a new SIMATIC SD
workspace to establish its mapping. Replace that workspace package with the backup and remove
any companion files omitted from the original. Import the mapped row and read the item back again
before saving. Handle newly created items and changes to merged tag tables in TIA Portal. Earlier
tag packages cannot remove added rows or clear values set by a merge.

## Editor limits

- The catalogue targets PC Runtime V21.1. Unsupported items stay locked. SIMATIC SD can omit
  details such as the layout of responsive grids. Check the applied bindings after import and
  verify their behavior on your target. Live verification is incomplete across the catalogue.
- The editor can create screens, global scripts and internal tags. PLC tags, text and graphic
  lists, graphics, user data types and faceplate types must already exist in TIA Portal.
- Rename or delete resources that already exist in TIA Portal in TIA itself, then open a fresh
  capture. Refresh the editable project's capture after any import before planning more changes.
- Before renaming, deleting, copying, grouping, ungrouping or moving an item between layers,
  the editor checks the affected YAML references and both screen script files. It recognizes
  direct calls such as `Screen.Items("Pump")` and `Screen.Items.Item("Pump")`, including
  escaped strings and the corresponding `this.Items` calls in exported handlers. The check
  includes every retained export. Rebinding a property can leave its earlier handler in the
  file. Review any reported handler and remove or update its remaining references before retrying.
- Missing declared modules, invalid scripts and unresolved item names in recognized calls
  block the structural edit. Review indirect calls yourself, especially through reassigned
  variables, `var` aliases, helpers and global modules. Static checks do not follow arbitrary
  JavaScript data flow. They never rewrite or run scripts. Running project scripts requires
  separate approval.

## Run a joint pilot

1. Pick a representative screen and name the expected Runtime behavior, such as the value an IO
   field should display and the destination of a navigation button. Use a saved disposable copy
   of the TIA project and open a current capture as an editable project.
2. Build the first half in the editor. Use the keyboard to place and move an object, cancel one
   placement, and save. Give the agent the remaining objects and expected behavior. Watch the
   changes arrive through the live link or the project folder. For a live batch, exercise pause,
   resume and undo, then apply the final batch again.
3. Review the combined draft in **Inspect and run**, resolve **Problems**, then approve the import
   through the chosen route. Read the result back and start WinCC Unified local simulation. Check
   the expected values and interactions in Runtime, then record the observed results and unresolved
   differences.
