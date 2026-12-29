# Verify the native preview against TIA Portal V21.1

This checklist covers the read-only integration. A successful stub build,
synthetic worker reply or archive test cannot establish live compatibility.

## Prepare a disposable target

Use Windows x64, TIA Portal V21.1, the Openness permissions needed for the
test account and a disposable Unified project with no connection to production
equipment. Keep all project files and test results private. Use a short local
working path outside the TIA project and outside the repository.

Use the [native setup](README.md#read-from-an-open-tia-portal-project) with the
original worker. In PowerShell, run the commands below from the native binary
folder. The explicit paths avoid picking up another CLI on the system PATH.

```powershell
.\deifinu-cli.exe --version
.\deifinu-cli.exe doctor --json
.\deifinu-cli.exe worker ping
.\deifinu-cli.exe worker list-portals
```

Check the worker is present, matches the embedded lock, reports protocol
0.2 and runs in a 64-bit process. Resolve any mismatch before attaching.
Keep Openness approval prompts enabled. A person reviews them in Portal.

## Check the live read

Record the build revision, Windows and Portal versions, device family,
screen count and initial modified state locally. Use a project with a screen
group, a screen window, a global script and an internal tag table. Check a
panel and a PC station separately when available. Start with a compiled and
saved device. Include a screen with two placements of one nested faceplate,
a project image and a localized list. Record the expected faceplate versions.

| Exercise | Expected result |
| --- | --- |
| Open **Project → Read from TIA Portal…** | No worker attaches until a specific process and project are chosen for device inspection. |
| Select **List running portals** and **Inspect devices** | The process, project, device, software and screen count match Portal. The native app makes no automatic device selection. |
| Decline an access prompt if Portal presents one | The UI reports the failure and offers no capture. A fresh request requires target selection again. |
| Change the open project in a disposable Portal session between inspection and read | The old request fails. It never falls back to another process or project. |
| Select **Read entire HMI** and then **Cancel read** while export is in progress | The UI remains responsive. No late result opens. The worker exits and temporary files are removed. Check any cleanup warning. |
| Complete a fresh read of a saved project | Detach succeeds. Screen names, groups, tag tables, scripts and companion files agree with the exported device. The initial project modified state is unchanged. |
| Leave **Include matching Saved resources** checked | **Matched Saved** identifies the correct device. Check the compile time if present, both instances and the nested version, image and translated list against the same saved compile. |
| Repeat with **Include matching Saved resources** cleared | The result says **VCI only**. The screen sources match the previous read. No Saved resources are included. |
| Read a device without a compile, or with an ambiguous software name | The VCI-only warning explains why the reader skipped matching. It never uses another station's resources. |
| In the disposable project, change and save a faceplate and recompile after the read, before preview | The old selection cannot publish with changed inputs. Save the compile and read again to refresh it. |
| Read a project with a pre-existing unsaved edit | The preview warns that it read unsaved content. It does not save, compile or close the project. |
| Choose **Select screens…**, preview a root with a nested window, then repeat and export a ZIP | The dependency is present. Reopen the ZIP with Portal closed. The preview starts with scripts off. Only approved synthetic code should be run. |

## Compare independent exports

1. Save a clean disposable baseline in Portal. Export the same device through
   the Portal VCI workflow. Create an editable copy from the native capture.
2. Open that saved copy and load the independent export in **VCI workspace**.
   Choose the exact device, including its software folder for a PC station.
   Select **Compare screens**. Inspect the reported paths and all five streams.
   Record any drift between the two export methods, including differences in
   encoding or absent companions. Keep the original files unchanged.
3. In a separate copy of the export, change a screen or script companion.
   Reopen that copy and repeat the comparison. A changed target must be blocked.
   A changed project screen against an intact baseline must require review.
4. Confirm the comparison did not modify either folder. Check the original
   project in Portal for unexpected changes.

Report each device and exercise as passed, failed or untested. Keep real
paths, project names, scripts, bundles, logs and screenshots private. Stop at
comparison. This preview cannot approve or perform an import. Actual import
and Runtime or panel validation need separate human review and testing.
