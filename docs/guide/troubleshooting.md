# Troubleshooting

## The desktop viewer cannot start

Check that the [WebView2 Evergreen Runtime](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution#the-evergreen-runtime-distribution-method) is installed. On an offline PC, use the x64 Evergreen Standalone Installer prepared in [Installation](installation.md#requirements). Restart Deifinu after installing the runtime.

If the installation or extraction is incomplete, use a fresh copy from a trusted source. If Deifinu reports that its portable folder is read-only, move or extract the entire portable distribution into a folder you can write to.

## Check prerequisites

Open **System check** in the desktop viewer or run `deifinu-cli doctor` from a new shell for an installed copy. Use the [explicit CLI path](installation.md#portable-copy) for a portable copy. The check reports local prerequisites. Loading a local bundle does not require TIA Portal to be running.

## A bundle does not open

Select the bundle's own folder containing its manifest, or choose the complete bundle archive. For a known local input, try the [synthetic example](installation.md#open-a-bundle-offline). Keep project files and customer identifiers out of public support reports.
