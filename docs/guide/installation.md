# Installation

## Requirements

The desktop distribution targets Windows x64. Keep the application files together. The viewer needs the Microsoft Edge WebView2 Evergreen Runtime. For an offline PC, prepare the **x64 Evergreen Standalone Installer** on a connected PC using the [official Microsoft download page](https://developer.microsoft.com/microsoft-edge/webview2/#download-section). Your organization may manage this runtime centrally.

## Installed copy

Run the Setup file from a trusted Deifinu distribution. If Windows SmartScreen prompts you, check that the package came from the expected source and follow your organization's installation policy. Deifinu uses Microsoft Defender SmartScreen. Microsoft can receive information about site and download activity for reputation checks. See the [Microsoft Privacy Statement](https://aka.ms/privacy) and [SmartScreen privacy details](https://learn.microsoft.com/en-us/legal/microsoft-edge/privacy#smartscreen).

Start **Deifinu** from the Start menu. In a new PowerShell window, run `Get-Command deifinu-cli` to confirm that the command resolves to `%LocalAppData%\DeifinuDesktop\current\deifinu-cli.exe`, then run `deifinu-cli doctor` to check prerequisites. In the desktop app, open **System check** and choose **Help** to open this guide offline.

## Portable copy

Extract the entire ZIP into a writable folder and start `Deifinu.exe` at its root. Keep the `current` folder and the other extracted files together. The portable copy uses its own data folder and makes no PATH changes. To use the portable CLI from a shell opened in the extracted folder, run `.\current\deifinu-cli.exe doctor`.

## Open a bundle offline

Before disconnecting, prepare a local bundle or copy the project's synthetic `examples/render-demo.deifinu` folder to your PC. Open Deifinu, choose **Open bundle**, then select the copied bundle folder or archive. Select a screen to inspect it. Reading an open TIA Portal project is a separate workflow.

Use **Licence** and **Third-party notices** in the viewer footer to read the viewer documents offline.
The files beside the guide folder include the notices for the entire desktop distribution.

### Open a compiled capture offline

1. Choose **Open VCI workspace** and select an exported WinCC Unified workspace. Under **Saved compile folder**, choose the matching device's `IM\HMI\I\<device>\Saved` folder. If Deifinu cannot verify the device, check the workspace and compile and explicitly confirm the pairing only if they belong together.
2. If a screen uses an unseen faceplate, expand **Faceplate registry**, choose an empty registry folder, then choose **Review compiled faceplate capture**. Check the type, version and dependencies, and choose **Register reviewed capture** to approve it. You can enter the exact compiled faceplate token to review one type.
3. Select the screens and choose **Open session bundle**. If a required resource is missing, review the omissions before choosing **Open partial preview**. Missing required resources block export.
4. Choose **Save as .deifinu ZIP** and save to a new `.deifinu` file. Choose **Use no registry this session** if a registry is selected, then reopen the ZIP with **Open bundle** to check the captured screens and resources.

### Read a screen from TIA Portal

Open the intended project in TIA Portal. In Deifinu, choose **Read from TIA Portal**, confirm the intended instance, project and device in the prompts, then select and read the screens. If TIA Portal asks for Openness access, verify the request in its own dialog. Choose **Disconnect from TIA** when you finish the live read.

### Keep the web viewer open while offline

Opening the hosted viewer and loading its built-in example for the first time require access to the site.
After both are loaded, keep the page open to continue with the example or open a local bundle without a
connection. Browser script decisions last until the page closes or reloads. Desktop decisions are saved
in the current desktop profile.

## Install an update from a trusted folder

1. In the installed app, open **About and updates**. Select **Trusted folder or network share** for **Update source**, then choose the folder containing the verified feed files and packages.
2. Leave **Include prereleases** clear for stable updates. A private RC feed offers an update only after you select **Include prereleases**. Choose **Check now** and confirm the offered version.
3. Choose **Download**. After verification, the current version stays open until you choose **Restart to update**. Save editor work and disconnect from TIA before restarting. If restart is blocked, [resolve the reported blocker](troubleshooting.md#an-update-does-not-apply), then retry.
4. After the app reopens, confirm the installed version in **About and updates** and check `deifinu-cli doctor` in a new shell.

## Remove the installed copy

Save your work, disconnect from TIA, and close Deifinu and any running Deifinu CLI commands. In Windows **Settings → Apps → Installed apps**, find **Deifinu** and select **Uninstall**. The uninstaller removes the PATH entry it added when it can still identify it. Use `Get-Command deifinu-cli -All` in a new PowerShell window to check command discovery. Keep project files, bundle exports and external registries. User settings in `%AppData%\Deifinu` can be reused by a later installation.
