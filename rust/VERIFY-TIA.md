# Verify Rust CLI reads against TIA Portal V21.1

This checklist covers the read-only integration. A successful stub build,
synthetic worker reply or archive test cannot establish live compatibility.

## Prepare a disposable target

Use Windows x64, TIA Portal V21.1, the necessary Openness permissions and a
disposable Unified project without connections to production equipment. Keep
all project files and test results private. Use a short local working path
outside the TIA project and outside the repository.

Follow the [worker setup](README.md#read-from-an-open-tia-portal-project).
In PowerShell, run these commands from the Rust binary folder. The explicit
paths avoid picking up another CLI on the system PATH.

```powershell
.\deifinu-cli.exe --version
.\deifinu-cli.exe doctor --json
.\deifinu-cli.exe worker ping
.\deifinu-cli.exe worker list-portals
```

Check that the worker matches the embedded lock, reports protocol 0.2
and runs in a 64-bit process. Resolve any mismatch before attaching.
Keep Openness approval prompts enabled. A person reviews them in Portal.

## Check the live read

Record the build revision, Windows and Portal versions, device family,
screen count and initial modified state locally. Use a project with a screen
group, a screen window, a global script and an internal tag table. Check a
panel and a PC station separately when available. Start with a compiled and
saved device. Include a screen with two placements of one nested faceplate,
a project image and a localized list. Record the expected faceplate versions.

Set `$portalPid` and `$projectPath` to the selected process ID and absolute
project path from `worker list-portals`. Verify the target before attaching.

```powershell
.\deifinu-cli.exe live devices --pid $portalPid --project $projectPath --json
```

Check `projectPath` and `devices` in the report. Set `$deviceName` and
`$softwareName` to the exact returned names. Set `$outputPath` to a new
`.deifinu` ZIP path in the private working folder. Choose a fresh destination
for each capture.

```powershell
.\deifinu-cli.exe live capture --pid $portalPid --project $projectPath --device $deviceName --software $softwareName --output $outputPath --json
```

| Exercise | Expected result |
| --- | --- |
| List running portals, then inspect one process | Listing requires no attachment. The inspected process, project, device, software and screen count match Portal. |
| Decline an access prompt if Portal presents one | The command fails without publishing a capture. |
| Change the open project in a disposable Portal session between inspection and read | The old request fails without falling back to another process or project. |
| Complete a fresh capture | Detach succeeds. Screen names, groups, tag tables, scripts and companion files agree with the exported device. The initial project modified state is unchanged. |
| Inspect the automatic Saved match | Check `compiled.identity` and `compiled.freshness`. Confirm both instances, the nested version, image and translated list against the same saved compile. A verified identity alone cannot establish freshness. |
| Repeat with `--vci-only` | The result omits compiled resources. The retained screen sources match the previous read. |
| Read a device without a compile or with ambiguous software identity | Review the warning explaining why matching was skipped. No other station's resources are selected. |
| Change a matched Saved input during capture in the disposable project | A detected input change blocks publication. Save the compile and read again. |
| Read a project with an existing unsaved edit | Check `isModified` and warnings. The CLI leaves the project open without saving or compiling it. |
| Repeat with `--screen` for a root with a nested window | The selection includes the dependency. Reopen the ZIP in the viewer or use the Rust `render` command with Portal closed. |

## Compare independent exports

1. Save a clean disposable baseline in Portal. Capture the full device with
   the Rust CLI and independently export that device through the Portal VCI
   workflow.
2. Extract the captured ZIP into a fresh private folder. Use `project create`
   with `--from` pointing to the extracted bundle folder containing the
   manifest. Create the editable project outside both inputs.
3. Run [`tia readiness`](README.md#compare-a-project-with-an-exported-device)
   against the independent VCI workspace. Choose the exact device path,
   including the software folder for a PC station. Compare each screen, its
   text and font libraries and both script modules. Record encoding differences
   and absent companions.
4. In a separate copy of the export, change a screen or script companion and
   repeat the comparison. A changed target must be blocked. A changed project
   screen against an intact baseline must require review.
5. Confirm the comparison did not modify either folder. Check the original
   project in Portal for unexpected changes.

Report each device and exercise as passed, failed or untested. Keep real
paths, project names, scripts, bundles, logs and screenshots private. Stop at
comparison. Direct import requires separate human approval in the Windows
application. Verify compilation and Runtime or panel behavior separately.
