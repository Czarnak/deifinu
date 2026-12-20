# M6 S1 WinCC Unified import and export session

Run this session on a disposable copy of UnifiedLab in TIA Portal V21.1 with the WinCC Unified PC Runtime device. The
fixtures use synthetic screens, scripts and internal tags. Keep the fixture files, exports, logs and screenshots
under the local ignored `priv/acceptance/m6-s1/` folder.

## Prepare the copy and fixtures

1. Close the original lab project. Open the disposable copy and record its full project file path and the exact HMI
   device name. Stop if the project path or its disposable status is unclear.
2. In the copy, disconnect all inherited VCI workspace mappings. Configure a new workspace pointing to its own empty
   folder. Keep the workspace folder separate from the fixture and evidence folders. Save the copy from TIA Portal.
3. Generate a fresh run of the fixture kit from the repository root.

   ```powershell
   pwsh -NoProfile -File scripts/acceptance/m6-s1/New-Fixtures.ps1 -RunName lab
   ```

   The command prints the fixture directory. Use a new run name for another generation. The faceplate case defaults
   to `DF_ArrowPlate_V_0_0_1`, the released type used by `DF_Strokes`. Verify that the type exists in the copy.
   Pass `-FaceplateType <released-type-name>` if the lab's equivalent type differs.

4. Start an evidence record with the TIA Portal version, device and device kind, disposable project path, the workspace
   path, enabled project languages and the available faceplate type. Check for objects named `DF_M6S1_*` before
   starting. Select another copy or reset the disposable copy if those names already exist.

## A. Import through VCI

If the workspace has no device folders yet, export one existing DF_ screen into it to establish the layout.
Copy one case's package into the matching device folder of the disposable VCI workspace. Keep companion files
together and use the exact path TIA Portal assigned. For a new object, drag the primary package file from the
workspace pane onto the matching collection in the project pane. For a replacement, update the files at the
existing mapping and use **Import from workspace** on that one mapped project row. Process each case individually
and capture any import warnings.
See the [Siemens VCI import steps](https://docs.tia.siemens.cloud/r/en-us/v21/using-tia-portal-version-control-interface/synchronization-of-the-workspace-with-the-project/exporting-and-importing-objects)
and [V21.1 Unified format support](https://docs.tia.siemens.cloud/r/en-us/v21.1/what-s-new-in-tia-portal/what-s-new-in-tia-portal-v21.1/simatic-wincc-unified/efficient-configuration?contentId=lT6yp9LuYbcjjfxn~O4wVg).

After each case, export that screen or table to a separate evidence folder. A TIA Portal success message alone
cannot establish an object's contents. Record both the expected semantic result and what TIA Portal actually exports.
For A03 and A09 keep the incoming and previous exports as evidence before replacing the workspace package.

| Case | Fixture | Inspect the live result and fresh export |
| --- | --- | --- |
| A01 | `A01-new-screen` | `DF_M6S1_New` was absent before the import. Look for its creation, with `KeepMe` present. If new-screen import fails, record that before testing an empty placeholder as a separate fallback. |
| A02 | `A02-replace-baseline` | Seed `DF_M6S1_Replace`, with `KeepMe.BorderWidth` set to 7 and both `KeepMe` and `OmitMe` present. If needed, use the placeholder fallback to set up A03. |
| A03 | `A03-replace-omitting` | Replace `DF_M6S1_Replace`. Check whether `OmitMe` disappears and whether `KeepMe.BorderWidth` resets to the device default or remains 7. Check the property panel if the export omits the property. |
| A04 | `A04-higher-layer` | `InLayer3` remains in `Layer_3` and draws above `KeepMe` in the overlapping region. |
| A05 | `A05-group` | `ProbeGroup` is present and still contains `GroupLeft` and `GroupRight` at their original offsets. |
| A06 | `A06-faceplate` | `ProbeFaceplate` resolves to the selected released type and opens with the expected adaptation and dimensions. |
| A07 | `A07-font` | `ProbeText` retains its text and font references, the languages enabled in the copy, and Courier New at size 26 and weight 700. Compare the panel and exported font and text libraries. |
| A08 | `A08-new-tag-table` | A new `DF_M6S1_Tags` table contains an internal DInt initialised to 17 and a Bool initialised to true. |
| A09 | `A09-tag-table-omitting` | Import into the same table. Check whether `DF_M6S1_Tags_Keep` changes to 23, and whether `DF_M6S1_Tags_Omit` survives with its type and value. |

If a layer, group, faceplate or other element disappears, retain the input, import warnings and fresh export. This
evidence determines which features Deifinu can write back.

## B. Import directly through Openness

With the original project closed, disconnect all VCI mappings in the disposable copy, including the workspace used
for Part A. Configure a new empty workspace and save the copy. The probe checks for one workspace at that exact
path with no object mappings or export files. For the reference check, create `DF_M6S1_DirectHost` in TIA Portal
after the direct test screen exists and use the `B-reference` file as the property recipe for its screen window.
Leave the probe workspace empty.

Build the standalone probe with the installed V21.1 Openness assemblies. Run one case per invocation. Use full local
paths to the copy and original project files, the empty workspace, the primary fixture and a new evidence folder.
For the HMI root use `-`. For a group use its exact path relative to the HMI collection, with `/` between group
names. Global scripts only have a root collection.

```powershell
dotnet build scripts/acceptance/m6-s1/DirectImport/M6.DirectImport.csproj
$probe = 'scripts/acceptance/m6-s1/DirectImport/bin/Debug/net48/M6.DirectImport.exe'
$inputFile = Join-Path $fixtures 'B-baseline/Screens/DF_M6S1_DirectScreen.screen.hmi.yml'
& $probe $copyProjectFile $originalProjectFile $testVciFolder $device screen DF_M6S1_DirectScreen `
    '-' $inputFile $newEvidenceFolder new --apply-to-disposable-copy
```

In the example, `$fixtures` holds the absolute path printed by the generator. Use `B-baseline` for new imports,
`B-edits` for replacements and `B-broken` for deliberate failures. For scripts choose `script` and the YAML with
its JavaScript companion beside it. For tag tables choose `tags` and the YAML file in `HMI tags`, which uses the
raw Openness format. Use the A fixtures for VCI tag tests.

| Case | Screen | Global script | Internal tag table | Record after the import |
| --- | --- | --- | --- | --- |
| B01 New | Root screen | New module | New table | Exact destination, generated contents, TIA message and fresh export. |
| B02 Replace | Same root name | Same module | Same table | Object/property omission, script result 17 → 23, updated tag value and whether the omitted tag survives. Check whether the reference screen still resolves. |
| B03 Group | Named screen group | Group API unavailable | Named tag-table group | Destination group and exported contents. |
| B04 Same name in another group | Root or first group already contains the name | Group API unavailable | Root or first group already contains the name | Whether import is scoped, rejected, or changes the other group. Capture the old location and the attempted destination. |
| B05 Open editor | Screen open in the editor | Module open in the editor | Table open in the editor | Whether the import is permitted and the editor refreshes. Compare the fresh export with what the UI displays. |
| B06 Malformed file | Existing screen and invalid YAML | Existing module and invalid YAML with its JS companion | Existing table and invalid YAML | TIA error, project dirty state and what remains in the project before closing it. Run this row last. |

For B03, start from a copy with the test groups present and the direct screen and table names unused anywhere.
For B04, retain the successful B03 objects and aim a new import with the same name at a different group or the HMI
root. For B05 and B06, establish the target before the test and record its current value so that an update or a
partial change is visible.

Inspect the probe's `result.json`, before and after inventories, and the exported objects under the evidence
folder. Exit 0 means the API reported success and the target read back. Exit 1 means an import was attempted
and failed, returned false, or did not read back. Exit 2 means the probe failed a guard or could not complete its
own work. Check group and name collisions in TIA Portal if the probe refuses before the Siemens API call.

Start each probe case with a saved, clean copy. Save only deliberately established test baselines in TIA Portal
after verifying their evidence. Following a deliberate failure or unexpected partial change, keep the observations
and close the copy without saving, then reopen it before the next case. The probe never saves.

## C. Capture PC Runtime defaults and the five new controls

1. Create `DF_M6S1_ControlDefaults` in TIA Portal with one unmodified toggle switch, bar, slider, checkbox and
   clock. Give each control a distinctive name. Record its type name and values shown for editable properties.
   Export the screen and all companion files.
2. Copy the screen to `DF_M6S1_Controls` and change settings on each control. Use distinct on/off states and labels
   for the switch and checkbox where supported. Use known lower and upper limits for the bar and slider and try
   an intermediate value. Change a visible clock setting such as format. Record the exact values, the expected
   Runtime response and any tags used. Export the edited screen and all companion files.
3. Capture the two screens in WinCC Runtime on the disposable project. Exercise the switch, slider and checkbox.
   Record the corresponding internal tag changes where bound. Exercise the bar at both limits and one intermediate
   value, and capture the clock display. Retain the Runtime and export evidence for S17.
4. Capture ordinary PC Runtime defaults with the existing CLI probe. It adds and removes a scratch screen and can
   leave the copy modified. Finish the sample setup first and save the copy in TIA Portal before running the probe.
   Pin the current portal process and the full disposable project path.

   ```powershell
   & $cli live probe-defaults --pid $portalProcessId --project $copyProjectFile --device $device `
       --allow-project-changes $defaultsEvidenceDirectory
   ```

   Retain `defaults.json` and the export. For catalogue types absent from the probe, place fresh instances in TIA
   Portal and read the default values from their property panels. For a faceplate also record the released type,
   which affects the interface. Capture the button and IO-field property panes for the S5 comparison.
5. In TIA Portal create `DF_M6S1_Responsive` with a responsive container and a deliberately named child. Record
   the container, nesting and child in the UI baseline. Attempt a VCI export and a read-only Openness export.
   Record refusal, warnings, omissions, and any marker in the exported files that can identify the screen as
   unsafe to replace. Preserve both the live baseline and the resulting files even when the export succeeds.

## D. Record editor observations

- Check the layer interface for a lock control. If present, confirm whether locking prevents object selection
  and movement, including by keyboard, and whether the lock is visible in an export.
- Ask the operator which TIA Portal editing shortcuts they use most often.
- Ask whether the operator edited `DF_Converters` manually after the December 14 import. Record the answer before
  attributing its export differences to the import.

## Evidence summary

For every case, record a row using these columns. Use `Pass`, `Fail`, `Blocked` or `N/A` with the reason and
an evidence pointer. Retain separate rows by kind and route when results differ. For a negative test, a pass
means the intended rejection occurred and the prior contents survived.

| Case | Kind | Route | Status | Expected and observed result | Before / after evidence |
| --- | --- | --- | --- | --- | --- |
| A01 | Screen | VCI | Pending | New screen created and read back | |
| B01 | Screen | Openness | Pending | New screen created and read back | |
| B01 | Global script | Openness | Pending | New module created and read back | |
| B01 | Internal tag table | Openness | Pending | New table and tags created and read back | |

Record which kinds support direct import for S23, whether omitting a tag preserves it for S20, the PC Runtime
defaults and unsupported export features for S5 and S6, and the five control samples for S17.
