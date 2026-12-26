# Installation

## Requirements

Use Windows 10 or 11 x64 with the Microsoft Edge WebView2 Evergreen Runtime. Deifinu includes the .NET runtime for the app and CLI. You can try the example, use the editor, open bundles and import exported VCI and Saved files without installing any Siemens software.

**Before going offline**, check that WebView2 Evergreen is installed. If needed, bring the **x64 Evergreen Standalone Installer** from the [Microsoft download page](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) and install it first. Your organization may manage this runtime centrally.

Choose **Setup** for Start menu access and a CLI on your user PATH. Choose the **portable ZIP** to keep the application and its settings together in a folder.

Deifinu 0.1.0 is unsigned. Obtain your file and `SHA256SUMS.txt` from a trusted distribution. In PowerShell, run `Get-FileHash .\DeifinuDesktop-stable-Setup.exe -Algorithm SHA256` or substitute the portable ZIP filename. Compare the hash with the line for that file. Stop if they differ. If Windows SmartScreen prompts you, check the source and follow your organization's installation policy.

The desktop viewer uses Microsoft Defender SmartScreen. Microsoft can receive information about site and download activity for reputation checks. See the [Microsoft Privacy Statement](https://aka.ms/privacy) and [SmartScreen privacy details](https://learn.microsoft.com/en-us/legal/microsoft-edge/privacy#smartscreen).

## Installed copy

Run `DeifinuDesktop-stable-Setup.exe` under the account that will use Deifinu. Start **Deifinu** from the Start menu and [try the example](#try-the-built-in-example).

To use the CLI, open a **new** PowerShell window. Run `(Get-Command deifinu-cli.exe).Source` and check that it points to `%LocalAppData%\DeifinuDesktop\current\deifinu-cli.exe`. Run `deifinu-cli doctor` to [check prerequisites](troubleshooting.md#check-prerequisites).

## Portable copy

Extract all of `DeifinuDesktop-stable-Portable.zip` into a writable folder and start `Deifinu.exe` at its root. Keep the `current` folder and the other extracted files together. The portable copy stores settings in its own `data` folder and leaves PATH unchanged. To use its CLI, open PowerShell in the extracted folder and run `.\current\deifinu-cli.exe doctor`.

## Try the built-in example

1. Look for **Ready for offline use** in **System check**. Live TIA integration is optional. If a desktop check fails, [resolve it](troubleshooting.md#the-desktop-viewer-cannot-start) and check again.
2. Choose **Open example** and select **Dynamics** in the **Screen** list.
3. Set **Scenario** to **All OK**, then **Faulted**. In English, **Ready** changes to **Needs attention** and a green indicator turns red. Switch back to **All OK** to reset those values.

Open **System check** → **Help** to return to this guide offline. **Licence** and **Third-party notices** in the viewer footer open the viewer documents. The files beside the guide folder include notices for the full desktop distribution.

## Open a bundle offline

Choose **Open bundle** for the folder containing `bundle.json` or **Open ZIP bundle** for a `.deifinu` or `.zip` archive. Select a screen to inspect it. For a bundle that includes editable sources, choose **Screen editor** → **New project from bundle** to [make an editable copy](screen-editor.md#open-and-edit-a-project). Review the code before [allowing scripts to run](scripts.md#test-an-event-in-run).

### Open a compiled capture offline

1. Choose **Open VCI workspace** and select an exported WinCC Unified workspace. Under **Saved compile folder**, choose the matching device's `IM\HMI\I\<device>\Saved` folder. If Deifinu cannot verify the device, check the workspace and compile and explicitly confirm the pairing only if they belong together.
2. If a screen uses an unseen faceplate, expand **Faceplate registry**, choose an empty registry folder, then choose **Review compiled faceplate capture**. Check the type, version and dependencies, and choose **Register reviewed capture** to approve it. You can enter the exact compiled faceplate token to review one type.
3. Select the screens and choose **Open session bundle**. If a required resource is missing, review the omissions before choosing **Open partial preview**. Missing required resources block export.
4. Choose **Save as .deifinu ZIP** and save to a new `.deifinu` file. Choose **Use no registry this session** if a registry is selected, then reopen the ZIP with **Open ZIP bundle** to check the captured screens and resources.

### Read a screen from TIA Portal

Live access needs TIA Portal V21.1, .NET Framework 4.8 and Openness permissions. Open the intended project in TIA Portal. In Deifinu, choose **Read from TIA Portal**, confirm the instance, project and device, then select and read the screens. Verify any Openness request in TIA Portal, including a renewed prompt after a worker update. Choose **Disconnect from TIA** when finished. [Importing changes](screen-editor.md#import-into-tia-portal) requires separate review and approval.

When you reopen the same live device, Deifinu refreshes the screen list on the existing connection. The device list, software names and project status may have changed in TIA Portal. Choose **Disconnect from TIA** and reconnect to refresh those details before compiling. Disconnecting leaves the previous read available offline. Read the screens again to make them the live selection for a later refresh.

Choose **Compile device…** and review **Save the project after compiling** each time. The checkbox starts off and remembers your last choice. Compiling can mark the project modified. To protect existing changes, Deifinu refuses compile-and-save if the project already has unsaved changes.

Wait for the result before closing or reloading Deifinu. **Screen editor** stays unavailable during live operations. After a confirmed save, Deifinu reads the same screens once if the workspace still belongs to that project and device. You can cancel the read. A cancelled or failed refresh leaves the save confirmed. Use **Read from TIA Portal** to refresh the screens again.

If Deifinu cannot confirm the compile result, check the project and compiler messages in TIA Portal before deciding whether to repeat the operation. If the desktop reports a confirmed save but the viewer is stuck, reload the viewer and read the screens again without repeating the save.

The editor targets Unified PC Runtime V21.1. Offline checks cover selected compiled resources from Unified PC targets 21.0.1.0 and 21.1.0.0 and Unified Basic 21.0.1.0. Full Runtime behavior on both PC versions and physical Basic and Comfort panels remains unverified. See **Known limitations** in the guide.

### Keep the web viewer open while offline

Opening the hosted viewer and loading its built-in example for the first time require access to the site.
After both are loaded, keep the page open to continue with the example or open a local bundle without a
connection. Browser script decisions last until the page closes or reloads. Desktop decisions are saved
in the current desktop profile.

## Update Deifinu

A fresh installation checks **GitHub** for stable updates at startup. Deifinu keeps saved preferences, including disabled checks and folder sources. In **About and updates**, clear **Check for updates at startup** for manual checks only or select **None** as the **Update source** to disable checks.

1. Select **GitHub** or [choose a trusted folder](#install-an-update-from-a-trusted-folder). Leave **Include prereleases** clear for stable updates.
2. Choose **Check now**. Review the offered version and choose **Download**. You can keep using the current version while the verified update waits.
3. Save your work, disconnect from TIA, finish CLI commands and close other Deifinu windows. Choose **Restart to update**. If restart is blocked, [resolve the reported blocker](troubleshooting.md#an-update-does-not-apply) and retry.
4. After the app reopens, confirm the new version in **About and updates**. For an installed copy, check `deifinu-cli doctor` in a new shell.

### Install an update from a trusted folder

For an offline PC, copy `releases.stable.json`, `deifinu-updates.stable.json` and the full `.nupkg` package for 0.1.0 together from the same trusted distribution. Check their hashes against `SHA256SUMS.txt`. Select **Trusted folder or network share** in **About and updates** and choose the folder. Keep it accessible until the update finishes. Follow steps 2–4 above.

## Remove the installed copy

Save your work, disconnect from TIA, and close Deifinu and any running Deifinu CLI commands. In Windows **Settings → Apps → Installed apps**, find **Deifinu** and select **Uninstall**. The uninstaller removes the PATH entry it added when it can still identify it. Use `Get-Command deifinu-cli -All` in a new PowerShell window to check command discovery. Keep project files, bundle exports and external registries. User settings in `%AppData%\Deifinu` can be reused by a later installation.
