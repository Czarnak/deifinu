# Troubleshooting

## The desktop viewer cannot start

Check that the [WebView2 Evergreen Runtime](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution#the-evergreen-runtime-distribution-method) is installed. On an offline PC, use the x64 Evergreen Standalone Installer prepared in [Installation](installation.md#requirements). Restart Deifinu after installing the runtime.

If the installation or extraction is incomplete, use a fresh copy from a trusted source. If Deifinu reports that its portable folder is read-only, move or extract the entire portable distribution into a folder you can write to.

## Check prerequisites

Open **System check** in the desktop viewer or run `deifinu-cli doctor --json` from a new shell for an installed copy. Use the [explicit CLI path](installation.md#portable-copy) for a portable copy. Exit code `1` means at least one check failed. Read the individual results. If Windows and WebView2 pass, missing TIA Portal or Openness access affects live integration only. You can still [try the built-in example](installation.md#try-the-built-in-example).

If PowerShell cannot find the installed CLI, open a new window and run `Get-Command deifinu-cli.exe -All` to look for conflicting copies. You can invoke the installed CLI directly with `& "$env:LOCALAPPDATA\DeifinuDesktop\current\deifinu-cli.exe" doctor`.

Review diagnostics before sharing. **Open GitHub draft** sends the displayed diagnostics to GitHub when the draft opens. Use **Copy diagnostics** to review and redact details locally. Keep project files, paths, customer identifiers and private captures out of support reports.

## A bundle does not open

Select the bundle's own folder containing its manifest, or choose the complete bundle archive. For a known local input, try the [built-in example](installation.md#try-the-built-in-example).

If the selected Saved compile folder moved or changed, select the correct folder again. A missing required resource prevents a ZIP export. Review the reported omissions before opening a partial preview. For a separate VCI-only operation, clear the compiled folder selection and start a fresh request.

## Review and register compiled faceplates

TIA Portal can stay open while Deifinu reads a stable `Saved` folder. If the project is locked or
changes during the read, wait for the active operation to finish and review the capture again.
If the main catalog and manifest identify different HMI software, check the selected device and
use a complete compile from one save. Keep the files in `general` together.

1. In **Faceplate registry**, choose a registry folder outside the compile and select **Review compiled faceplate capture**. Choose the [matching Saved folder](installation.md#open-a-compiled-capture-offline).
2. Expand **Simulation warnings** to see which interactions are disabled, which bindings are read-only and where tag quality is unavailable. These warnings allow registration. For conflicting versions, choose the reviewed definition by its content hash.
3. **Blocking errors** prevent registration of the reviewed capture. If only an unrelated definition failed, enter the exact **Compiled faceplate token** from the screen's `ContainedType`, for example `Motor_V_1_0_2`, and review again. The selected type still needs all its nested definitions and required resources.
4. Choose **Register reviewed capture**. If the source or registry changed, review the new result before retrying. In the VCI workspace, choose **Open session bundle** with the registry selected to check the resolved instances. Export again to update a previously saved bundle.

For the same single-type review in PowerShell, replace the example paths and type with your own.

```powershell
deifinu-cli faceplates inspect .\Registry .\Lab\IM\HMI\I\0\Saved --type Motor_V_1_0_2 --json
```

Check the definitions, dependencies and diagnostics. After reviewing them, put the returned
`review.token` in `$reviewToken` and use the same registry, source and type.

```powershell
deifinu-cli faceplates register .\Registry .\Lab\IM\HMI\I\0\Saved --review $reviewToken --type Motor_V_1_0_2
deifinu-cli faceplates list .\Registry --json
```

Append `--select <contained-type> <content-hash>` to registration for each required conflict
choice. Omit `--type` from both commands to review and register the entire capture.

## Script suggestions or checks are missing

Check the [script editor status](scripts.md#when-something-goes-wrong) before relying on an empty
problem list. A missing capture, an interrupted Web download or an unsupported binding can each
limit assistance. Look up a [diagnostic by ID](script-diagnostics.md) or check the
[Unified API reference](script-reference.md) for the operation.

## An update does not apply

If the source is unavailable, you can continue offline. Reconnect and use **Check now**, or [use a trusted folder](installation.md#install-an-update-from-a-trusted-folder). An unavailable source leaves the latest version unknown.

If a restart is blocked, follow the message in **About and updates**. Save unsaved editor work, disconnect from TIA, wait for any active command, or close the other Deifinu window as applicable. Retry **Restart to update** after resolving the blocker.

If the package stream stalls for 30 seconds, Deifinu stops waiting. A stalled delta download falls back to the full package once. If the full download stalls, check the connection or trusted folder and choose **Download** again.

If the downloaded update is missing or damaged, choose **Download** again for the same offer. For a trusted folder, confirm it still contains the original feed and package files. If the file is temporarily inaccessible, restore access and retry **Restart to update**. Deifinu verifies the package again before restarting.

If the restart helper fails after the app closes, reopen Deifinu from the Start menu and retry from **About and updates**. If the app reports that an update may still be active, let it finish before retrying or running Setup.
