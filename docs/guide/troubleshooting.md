# Troubleshooting

## The desktop viewer cannot start

Check that the [WebView2 Evergreen Runtime](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution#the-evergreen-runtime-distribution-method) is installed. On an offline PC, use the x64 Evergreen Standalone Installer prepared in [Installation](installation.md#requirements). Restart Deifinu after installing the runtime.

If the installation or extraction is incomplete, use a fresh copy from a trusted source. If Deifinu reports that its portable folder is read-only, move or extract the entire portable distribution into a folder you can write to.

## Check prerequisites

Open **System check** in the desktop viewer or run `deifinu-cli doctor` from a new shell for an installed copy. Use the [explicit CLI path](installation.md#portable-copy) for a portable copy. The check reports local prerequisites. Loading a local bundle does not require TIA Portal to be running.

## A bundle does not open

Select the bundle's own folder containing its manifest, or choose the complete bundle archive. For a known local input, try the [synthetic example](installation.md#open-a-bundle-offline). Keep project files and customer identifiers out of public support reports.

If the selected Saved compile folder moved or changed, select the correct folder again. A missing required resource prevents a ZIP export. Review the reported omissions before opening a partial preview. For a separate VCI-only operation, clear the compiled folder selection and start a fresh request.

## Script suggestions or checks are missing

Check the [script editor status](scripts.md#when-something-goes-wrong) before relying on an empty
problem list. A missing capture, an interrupted Web download or an unsupported binding can each
limit assistance. Look up a [diagnostic by ID](script-diagnostics.md) or check the
[Unified API reference](script-reference.md) for the operation.

## An update does not apply

If a restart is blocked, follow the message in **About and updates**. Save unsaved editor work, disconnect from TIA, wait for any active command, or close the other Deifinu window as applicable. Retry **Restart to update** after resolving the blocker.

If the download fails verification, confirm the trusted folder still contains the original feed and package files. Use **Check now** and **Download** again. If the restart helper fails after the app closes, reopen Deifinu from the Start menu and retry from **About and updates**. If the app reports that an update may still be active, let it finish before retrying or running Setup.
