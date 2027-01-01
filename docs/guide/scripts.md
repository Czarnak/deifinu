# Write and check Unified JavaScript

Open an editable project in [Screen editor](screen-editor.md#open-and-edit-a-project) on the
desktop or in Deifinu Web. Choose the HMI device that owns the script. The editor uses its
captured tags, screens and global modules. Opening a script, typing and asking for suggestions
leave the project files untouched. None of these actions runs JavaScript.

## Try a property script

1. In a working copy, select a screen object with an editable **Visible** property. Open
   **Events and scripts** and select **Visible** under **Script property**.
2. Select **Expand** for a larger editor. Check the object, parameters and expected result.
   In the example below, replace `Run` with a Boolean tag on this device. Press
   `Ctrl + Space` between the quotes to find one.

   ```js
   const running = Tags("Run");
   return running.Read();
   ```

3. Remove the parentheses after `Read`. The result is a reference to a method. The property
   needs a Boolean. Review the finding, then restore `Read()` to call the method.
4. Choose **Apply property script** to put the corrected script in the project draft, or
   **Discard draft** to leave the existing property alone. **Collapse** changes only the view.

The editor supplies the function header. Enter only the body. A synchronous property needs an
immediate result on every normal path. Check the displayed type before returning a value.
An asynchronous operation that returns a Promise cannot supply that result directly.

## Edit an event

Select a rectangle and open **Events**. In **Events and scripts**, choose **Tapped** under
**Event** and **JavaScript** under **Action**. The editor supplies an asynchronous handler
with the [parameters for that event](script-reference.md). Enter the body to log the object name.

```js
HMIRuntime.Trace(item.Name);
```

Use **Import global script** to add a module. Use the displayed alias in your call.
Pending imports stay with the event until **Apply event**. In a property body, use names
already in scope. You cannot insert a module import inside a function.

Switching to **Set tag** or **Change screen** keeps the JavaScript draft available. Review
any replacement prompt before applying a different action or removing a handler. Choose
**Convert to JavaScript** only when you want the generated action as your starting point.
If the screen has an event module, **Link existing function** lists exports whose parameter
names and order match the event. **Remove handler** leaves the function in the module.

### Faceplate events

Select the faceplate container on the screen. The editor reads additional interface events
from the exact captured type and version. If an event is missing, check the project’s embedded
definition and its declarations. A missing, ambiguous or unsupported declaration cannot supply
a new handler. The screen editor does not change the faceplate type.

For example, a faceplate script can raise a declared event with
`Faceplate.RaiseEvent("Pulse", { Code: 17 })`. The owning container’s `Pulse` handler receives
`item, Code` when the declaration specifies one integer named `Code`. Use the names and order
shown in the editor. In Run, trigger each instance separately and check which handler ran.

## Test an event in Run

1. Choose **Apply event**, save the project, then open **Inspect and run** and choose **Run**.
   When isolated handlers are available, Run starts with those. To include imported or
   faceplate scripts, choose **Run all project scripts** if offered. Review the current code
   and bindings before choosing **Allow scripts**. Choose **Keep Inspect** to decline.
   Script approval is separate from TIA import approval.
2. Click the rectangle from the example or focus it and press Enter or Space. Look for its name
   in **Trace**. For focus events, move between two objects. For a touch area, swipe across it.
   Check **Problems** if the expected change is missing.
3. For an eligible control with an active handler, look in **Properties** for **Simulator input**.
   Select a **Control event** and choose **Simulate event**. For `CommandFired`, enter a signed
   32-bit **Command ID** and select **Custom command** for a custom ID. Wait for Run to be ready
   before retrying a rejected input. A queued event still needs an observable result.

To test keyboard events, click an object with a `KeyDown` or `KeyUp` handler. On a screen
without a positive `TabIndex`, pressing `Tab` keeps that object active for the next key.
Press `Esc` and then `Tab` to move forward, or `Shift` + `Tab` to move back. Entering by
keyboard and using native controls keep normal browser navigation. Run reserves `Tab`
for navigation and does not send it to scripts. For screens with a positive `TabIndex`,
Run uses browser focus order. Check the configured sequence in Unified Runtime.

Simulator input supplies initialization, command, media and diagnostic button events to the
handler. It does not initialize a real control, play media or operate TIA Portal. In Deifinu,
`InputFinished` runs only after a successful change to a directly bound, writable tag on an
input-enabled IO field. Unchanged or rejected input does not fire it here. Check these cases
in Unified Runtime, where input can finish without a value change.

For a `Real` or `LReal` field with a scientific format such as `{E2}`, use the display
language's decimal separator. For example, enter `1,24E+3` in German or Polish to store
`1240`. These fields also accept `1.24E+3` with an explicit exponent. Integer tags reject
exponent input.

### Inspect an off-screen monitor

An object can monitor a tag from [outside the screen](screen-editor.md#place-objects-outside-the-screen).
Supported bindings and tag triggers stay active while the owning screen instance is loaded.
Scripts still need approval and must be running in the selected scope.

1. In **Simulate**, choose **Run** and check the script scope. Change the monitored tag
   with **Show outside screen** off, its default. Check **Trace**, the **Write log** or
   the value the handler updates.
2. Enable **Show outside screen** and choose **Center workspace**. Select the monitor to
   inspect it. Change the tag again. The same instance receives the change. Revealing the
   workspace preserves tag values, open popups and script approval.
3. Clear **Show outside screen** to restore the previous zoom and scroll position. Unload
   the owning screen and change the tag again. That instance's trigger should stop.

The option resets for a new screen or script session. It exposes the surrounding workspace
of the main screen. Embedded screens, faceplates and popups keep their own clipping.
Open **Beyond diagnostic workspace** below the view to see authored objects that do
not fit even at **Center workspace**. The list appears only when there are such objects.
Opening a read-only bundle leaves their coordinates unchanged.
Visibility rules still apply. A script can move an object beyond the workspace during Run
without changing its saved position.

Only the part of a control inside the screen accepts operator clicks and taps. A fully
off-screen control skips keyboard focus. If a focused input moves entirely outside, it
loses focus and discards uncommitted input. With the workspace shown, hold `Space` and
drag over the canvas to pan without pressing a button. Tapping `Space` alone can activate
a focused HMI button. Use the middle mouse button to pan while editing a text field.

## Work across global modules

Open **Global scripts**. Select a module or choose **New module**, enter a unique script
name and choose a project directory under the device's `Scripts` folder. The editor accepts
the complete module, including imports and exports. For example, put this in `MotorLimits`.

```js
/**
 * Check whether the motor has reached its operating speed.
 * @param {number} rpm Measured speed in revolutions per minute.
 * @returns {boolean} True at or above the operating threshold.
 */
export function atSpeed(rpm) {
  return rpm >= 1200;
}
```

Use **Create script** for the new module. In another global module on the same device, try

```js
import * as limits from "MotorLimits";

export function describeSpeed(rpm) {
  return limits.atSpeed(rpm) ? "At speed" : "Starting";
}
```

Hover over `atSpeed` in the caller, then use `F12` to find its definition. Change the
exported name and return to the caller. The analysis can see unapplied changes in related
modules on the same device. **Apply script** affects just the active module. Check and apply
dependencies separately before running or exporting. Use **Module actions** for supported
renames and deletions. Resolve affected drafts first and review any warnings about references.

A new module needs a unique name on its device and two free files in the chosen folder,
`<name>.hmi.yml` and `<name>.hmi.js`. Capitalization alone cannot distinguish them. A conflict
keeps your text in the editor while other scripts continue to see the existing module.
Choose a free destination or discard the draft. **Create script** checks again when you submit,
even if language assistance is unavailable.

## Suggestions, snippets and JSDoc

- Type a dot after an object or press `Ctrl + Space` at the cursor. In recognized arguments
  such as `Tags("…")`, suggestions use names from this device. Check the owner and type when
  names look alike. A computed string can prevent a unique match.
- Hover over a member for its type and description. Type `(` after a function name to see
  the signature. Check which parameter is active as you move through the arguments.
- Select a suggestion with the arrow keys. Press `Enter` or `Tab` to accept it, or `Esc` to
  dismiss it. An import suggestion can add a visible module import or a pending event import.
  Review the alias. Undo reverses the insertion and its associated import together.
- Look for a snippet such as **Tag read**, **Trace**, **Export function** or **Return property
  value**. Available templates depend on the kind of script. Use `Tab` to move through the
  placeholders and replace the example values.
- Type `/**` on the line above a function you wrote and request the JSDoc template.
  Supply the description, parameter types and return documentation as in `atSpeed`.
  These are ordinary JavaScript comments. Deifinu uses them for help and advisory checks.
  They do not enforce types during execution.

See the [Unified API reference](script-reference.md) for the documented signatures,
arguments, return values and restrictions available to this editor.

## Read and resolve findings

Start with the first error in the script's **Problems** list. Select the location to
review the affected code, import or binding. Project-level findings concern applied changes
and can differ from findings in an open draft.

- **Error** blocks the affected operation. Correct unfinished code or resolve the structural
  problem. Project safeguards such as read-only bindings and source conflicts still apply.
- **Warning** identifies a likely mistake, such as a call with the wrong argument type.
- **Information** describes a limitation or a risk, including a partial capture or a
  difference between the simulator and Runtime.
- **Hint** highlights a possible improvement, such as an unused local.

Use the [diagnostic reference](script-diagnostics.md) to look up a rule ID and compare
examples. For a finding with a quick fix, press `Ctrl + .`, read the proposed change and
select it only if it matches your intent. Use `Ctrl + Z` to undo it. Review the result again.
Tag spelling fixes preserve every array index. A capture can omit individual elements.
Check the declared bounds and the intended index before changing a read or write.

Use **Check settings** to choose a profile. **Recommended** is the default. **Essential** keeps high-confidence checks.
**Strict** adds checks that need more judgment, including repeated reads and discarded
Promises. Adjust advisory rules locally. Filtering the list changes what you see.
Mandatory validation stays active in every profile. Comments such as `@ts-ignore` and
`@ts-nocheck` stay in the source. Deifinu ignores these directives when checking JavaScript.

The editor lists 50 findings per page. For a script with more than 200 advisory findings,
it prioritizes warnings, displays up to 200 findings and reports **Partial coverage**.
Correct issues and check again to see the rest. Open the status beside **Commands** to
review the target profile, missing project data or recovery options.

## Keep or discard your work

Each script has its own in-memory draft, cursor and undo history. Use **Script drafts** to
return to one after changing objects or when a narrow window hides the canvas. Unapplied
scripts can be lost on reload, close or crash. Project recovery can only include applied work.

1. Apply or create each script you want to keep. If a submission fails, correct the problem
   in the open draft. **Discard draft** restores the last applied source or removes an
   uncreated module.
2. Choose **Save project** or **Download project ZIP**. If prompted, review the script list.
   **Return to editing** cancels the operation. Discarding a listed draft loses its edits.
3. Check the saved folder or downloaded ZIP before closing. A new Web project requires a ZIP.
   A download request alone does not confirm that the browser saved the file.

If a file changed elsewhere, compare the current project source with your draft. Copy any
text you need before discarding. Choose **Keep my draft** only after reviewing the new base,
then merge any needed changes and apply again. A portable copy cannot track subsequent
changes to the original folder.

## Keyboard commands

Focus the code first. Use the editor controls if your browser reserves a shortcut.

| Action | Keys |
| --- | --- |
| Ask for suggestions | `Ctrl + Space` |
| Show quick fixes | `Ctrl + .` |
| Go to a definition | `F12` or `Ctrl + click` |
| Peek at a definition | `Alt + F12` |
| Move back or forward | `Alt + Left` or `Alt + Right` |
| Go to a line | `Ctrl + G` |
| Find a symbol or module | `Ctrl + Shift + O` or `Ctrl + P` |
| Find or replace | `Ctrl + F` or `Ctrl + H` |
| Toggle line comments | `Ctrl + /` |
| Undo or redo in this script | `Ctrl + Z` or `Ctrl + Y` |
| Adjust text size over the code | `Ctrl + mouse wheel` |
| Apply this script or create this module | `Ctrl + Enter` |
| Save the project after reviewing drafts | `Ctrl + S` |
| Dismiss suggestions or search, then collapse an expanded local script | `Esc` |

## When something goes wrong

- **Syntax only.** Editing can continue while assistance is unavailable. Deifinu Web loads
  local analysis files in the background. If interrupted, reconnect and retry. Save or
  download your work before reloading. The desktop distribution includes these files.
- **Partial coverage.** Check the selected device, missing project files and unresolved
  imports. An empty list cannot establish that omitted code or resources are correct.
- **A name has no definition.** Check its spelling, module export and owning device.
  For resources available only in the capture, inspect the read-only information.
- **A script is read-only.** Review the binding and the retained source. A property with
  another dynamic binding, an event without a verified signature or a missing module
  can prevent edits. An `InputFinished` handler requires an input-enabled IO field.
- **A finding mentions simulation.** Check support in the intended environment separately.
  This editor targets Unified PC Runtime V21.1. A panel, another version or an unknown
  Runtime build may behave differently.
- **A browser or Node name is missing.** The checker uses ECMAScript 2022 declarations
  and selected Unified operations. It does not assume browser or Node globals are available
  to the HMI. Check the target's documentation before relying on a host-specific function.

These local checks are advisory and cannot certify Unified Runtime behavior.
They cannot establish operator intent, live PLC values,
permissions, timing or the result of execution. A script such as `return !running.Read();`
can have the right type and still invert the intended behavior. Verify the expected result
separately before deploying changes.
