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

For editing, choose **Project → Create empty project** or **Create from VCI or bundle**
and give the copy a new folder name ending in `.deifinu`. Choose **New screen** or
**Add object**, review **Check changes**, then select **Save changes**. When **Move** shows
offsets, enter the horizontal and vertical displacement in pixels. Use **Project →
Undo last save** to restore the previous version. The native preview keeps project scripts
disabled and cannot import changes into TIA Portal.
