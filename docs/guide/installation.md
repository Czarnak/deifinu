# Installation

## Requirements

The desktop distribution targets Windows x64. Keep the application files together. The viewer needs the Microsoft Edge WebView2 Evergreen Runtime. For an offline PC, prepare the **x64 Evergreen Standalone Installer** on a connected PC using the [official Microsoft download page](https://developer.microsoft.com/microsoft-edge/webview2/#download-section). Your organization may manage this runtime centrally.

## Installed copy

Run the Setup file from a trusted Deifinu distribution. If Windows SmartScreen prompts you, check that the package came from the expected source and follow your organization's installation policy. Deifinu uses Microsoft Defender SmartScreen. Microsoft can receive information about site and download activity for reputation checks. See the [Microsoft Privacy Statement](https://aka.ms/privacy) and [SmartScreen privacy details](https://learn.microsoft.com/en-us/legal/microsoft-edge/privacy#smartscreen).

## Portable copy

Extract the entire ZIP into a writable folder and start `Deifinu.exe` at its root. Keep the `current` folder and the other extracted files together. The portable copy uses its own data folder and makes no PATH changes. To use the portable CLI from a shell opened in the extracted folder, run `.\current\deifinu-cli.exe doctor`.

## Open a bundle offline

Before disconnecting, prepare a local bundle or copy the project's synthetic `examples/render-demo.deifinu` folder to your PC. Open Deifinu, choose **Open bundle**, then select the copied bundle folder or archive. Select a screen to inspect it. Reading an open TIA Portal project is a separate workflow.

Use **Licence** and **Third-party notices** in the viewer footer to read the viewer documents offline.
The files beside the guide folder include the notices for the entire desktop distribution.

### Keep the web viewer open while offline

Opening the hosted viewer and loading its built-in example for the first time require access to the site.
After both are loaded, keep the page open to continue with the example or open a local bundle without a
connection. Browser script decisions last until the page closes or reloads. Desktop decisions are saved
in the current desktop profile.
