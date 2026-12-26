# Update recovery and restart coordination for rc.5 and rc.6

Run these checks on the primary PC as the designated disposable account in an ordinary PowerShell window. Use the verified rc.5 and rc.6 installers in this kit and keep this account's evidence under `DeifinuUpgradeEvidence`. Use **About and updates** from the installed desktop. Record the status text and installed version at each checkpoint. Keep the three completed package-route runs as their own evidence.

## Set up the recovery session

Run the [test kit](README.md)'s read-only verification and `test-upgrade.ps1` inventory before installing. Use an owned rc.5 installation from the lifecycle tests with the original PATH baseline available, or start with all four Deifinu roots absent and capture a fresh baseline. Finish active work and close any other Deifinu windows, CLI commands and workers under this account.

```powershell
$kit = 'C:\Users\Public\DeifinuAcceptance-rc5-rc6'
$pwsh = Join-Path $kit 'powershell\pwsh.exe'
$inventoryScript = Join-Path $kit 'test-upgrade.ps1'
$probeScript = Join-Path $kit 's14\Invoke-RecoveryProbe.ps1'
$kitManifest = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json
$local = [Environment]::GetFolderPath('LocalApplicationData')
$install = Join-Path $local 'DeifinuDesktop'
$app = Join-Path $install 'current\Deifinu.exe'
$cli = Join-Path $install 'current\deifinu-cli.exe'
$fullFeed = Join-Path $kit 'feeds\full-only'
$evidence = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'DeifinuUpgradeEvidence'
$session = Join-Path $evidence ('S14-Recovery-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -Path $session -ItemType Directory -ErrorAction Stop | Out-Null
& $pwsh -NoProfile -File $inventoryScript | Set-Content -LiteralPath (Join-Path $session 'before.json')
```

If the recorded inventory has no install and no conflicting roots or processes, verify and start rc.5 Setup as follows. Complete Setup normally and check that the inventory now reports `0.1.0-rc.5`. If there is a conflicting install, settings, prior test cache, or active work, stop and retain the inventory.

```powershell
$baseSetup = Join-Path $kit $kitManifest.setup
$baseRecord = $kitManifest.files | Where-Object path -CEQ $kitManifest.setup
if ((Get-Item -LiteralPath $baseSetup).Length -ne $baseRecord.size -or
    (Get-FileHash -LiteralPath $baseSetup).Hash -ine $baseRecord.sha256) { throw 'Unexpected rc.5 Setup file.' }
$setup = Start-Process -FilePath $baseSetup -PassThru -Wait
if ($setup.ExitCode -ne 0) { throw "rc.5 Setup exit code $($setup.ExitCode)" }
& $pwsh -NoProfile -File $inventoryScript
```

## Corrupt package, unavailable folder and stale download

1. Before downloading any valid full package on this installation, run the following command and copy the printed path of the disposable corrupt feed. The receipt gives the expected and actual SHA-256 and confirms the size is unchanged. Existing verified kit assets stay intact.

   ```powershell
   & $pwsh -NoProfile -File $probeScript -Probe CorruptFullFeed
   ```

2. Select **Trusted folder or network share**, choose the printed path, enable **Include prereleases**, and select **Check now**. An rc.6 offer should appear. Select **Download**. Expect a download failure with **Restart to update** unavailable. Record the failure and confirm the install is still rc.5. If the offer is absent or a staged package exists before the click, stop and capture that state.
3. Keep the same source selected. Paste the printed corrupt feed path at the next prompt. Rename that disposable folder to make the configured source unavailable. Select **Check now** and record the unavailable source status and unchanged rc.5. Return to PowerShell and press Enter to restore the folder name. This exercises an unreachable local folder. The SMB test below covers loss of a network connection.

   ```powershell
   $badFeed = Read-Host 'Paste the corrupt feed path printed by the probe'
   if ([IO.Path]::GetFileName($badFeed) -cne 'corrupt-full' -or
       [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($badFeed)) -notmatch '^[0-9]{8}-[0-9]{6}-Recovery-CorruptFullFeed-[a-f0-9]{8}$' -or
       [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($badFeed)) -ine $evidence) {
       throw 'Choose the disposable feed created by the corrupt full probe.'
   }
   Rename-Item -LiteralPath $badFeed -NewName 'corrupt-full-unavailable' -ErrorAction Stop
   try { Read-Host 'After recording the unavailable-source status, press Enter to restore the folder' | Out-Null }
   finally { Rename-Item -LiteralPath ($badFeed + '-unavailable') -NewName 'corrupt-full' -ErrorAction Stop }
   ```
4. Choose `$fullFeed`, check again and download. Expect a completed download with rc.5 still installed. Select **None** as update source before restart. Verify **Restart to update** is unavailable, close the app normally and reopen it. The recorded installed version should still be rc.5. Repeat with **Include prereleases** cleared after re-staging, unless the same checkpoint was recorded in the channel tests. Re-select the verified full-only folder, opt in, check and download or revalidate before continuing.

## Second desktop and installed CLI

With a verified rc.6 download and the original rc.5 desktop window open, start another instance of the same installed executable. Save the private process listing immediately before trying to restart the original window.

```powershell
$second = Start-Process -FilePath $app -PassThru
Get-Process -Name Deifinu | Where-Object Path -EQ $app | Select-Object Id, Path |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $session 'two-desktops.json')
```

1. Verify both windows exist. In the original one select **Restart to update**. Expect a message asking you to close the other window, both windows to remain usable, and rc.5 to remain installed. Close the second window normally and keep the original open. A process listing with fewer than two matching process IDs leaves this checkpoint inconclusive.
2. In PowerShell, run the following probe. The helper starts the actual installed CLI on a synthetic offline VCI inventory. Wait for it to print the CLI PID, then select **Restart to update** while the probe is still waiting for input. Expect a message asking you to wait for the CLI command and the desktop to remain on rc.5. Enter the message at the prompt. The helper drains redirected output and the CLI exits normally with the expected synthetic diagnostics. The receipt records the PID and whether it was still alive after the attempt.

   ```powershell
   & $pwsh -NoProfile -File $probeScript -Probe HoldCli
   ```

## Failed native handoff and safe retry

1. With only one rc.5 desktop open and rc.6 staged through `$fullFeed`, run the next probe. It holds an exclusive read handle on the disposable install's existing `Update.exe`. Leave the probe running and select **Restart to update** in the desktop. Observe whether a failure message appears before or after the desktop closes. Record the text and dismiss the message. If no failure appears while the handle is held, record exactly what happened. Then enter the observation at the PowerShell prompt to release the handle. The probe verifies the updater bytes are unchanged.

   ```powershell
   & $pwsh -NoProfile -File $probeScript -Probe HoldUpdater
   ```

2. When the coordinator has exited, record inventory. Expect rc.5 to start and remain usable. Relaunch the desktop using `Start-Process -FilePath $app` if it closed. Verify that `$cli --help` can run using the call operator in the command below. Confirm no other installation process remains open before retrying. Capture any private App or CLI logs for unexpected outcomes.

   ```powershell
   & $pwsh -NoProfile -File $inventoryScript | Set-Content -LiteralPath (Join-Path $session 'after-failed-handoff.json')
   & $cli --help
   if ($LASTEXITCODE -ne 0) { throw 'The installed CLI has not recovered.' }
   ```

3. Check and download or revalidate from `$fullFeed`. Select **Restart to update** explicitly. Expect rc.6 to open and the installed CLI to respond. Record the installed version and CLI path, then run the lifecycle runbook's installed file and PATH checks. If rc.5 did not relaunch after the failed handoff or the version advanced while the lock was held, retain the receipt and treat the forced-failure result as inconclusive pending review.

## Manual rollback and repair

1. After verifying rc.6, record installed version, CLI path, PATH evidence and the expected retained-settings checks from the lifecycle runbook. In **About and updates** set the source to **None** and clear **Include prereleases**. Close all Deifinu processes normally. Use Windows **Settings → Apps → Installed apps → Deifinu → Uninstall**. Wait for removal to finish and run the read-only inventory. Expect no installed root, the original user PATH evidence restored, and settings retained as specified in the lifecycle runbook.
2. Rerun the verified rc.5 Setup command from the first section. Verify rc.5, the intended retained settings, the exact executable seen by a fresh-shell `Get-Command deifinu-cli.exe`, and usable desktop and CLI. Keep the source **None**. The downgrade is the result of explicitly choosing the previous installer.
3. Close the app and CLI normally and run the same verified rc.5 Setup again over rc.5. Capture the installer outcome, version, settings and a fresh-shell CLI lookup. Keep the installer and after-repair evidence even if Setup fails to perform the repair. Complete the lifecycle checklist before you uninstall or quarantine test state.

## Timed checks and resource dependencies

- **During a download over SMB.** Use an approved, disposable, controllable SMB share with the verified `$fullFeed` files and enough throttling to observe the client fetching the full package. Use a fresh rc.5 installation or verify the exact full cache file is absent. Start **Download** and record a growing package transfer before disconnecting only this share. Capture the failure, absence of an enabled restart and unchanged rc.5. Restore the share, recheck, download again and record a safe retry. Repeat separately with the share still connected and switch source to **None**, choose another legitimate local feed or clear **Include prereleases** during the observed transfer. Record the interrupted operation, effective preference and lack of an applicable stale update. Read a fresh valid offer and explicitly download again before restart. The fixed local feed and a completed download cannot establish an in-flight interruption. No share is provisioned by this kit.
- **Active work in the same desktop or a remaining worker.** With rc.6 staged, use an approved synthetic input that produces an independently observable read, write, export or cancellation in flight, then try **Restart to update** in that same desktop. Expect the active-operation blocker, no forced termination and normal completion or cancellation. Use installed worker preflight or a separately approved disposable worker test to capture the worker PID and executable path for the worker checkpoint. If the worker appears only inside the controlled CLI run, note that the CLI blocks restart first. Keep a worker-only check open unless it overlaps with the restart and its distinct blocker is observed. Live TIA attachment requires a separate check on an approved disposable project.
- **Admission during handoff.** During a successful staged restart, separately record a new installed CLI `--help` attempt in the observed handoff interval. Expect an update-in-progress response and a successful command after rc.6 relaunches. Leave the packaged admission checkpoint inconclusive if the attempt lands before or after handoff. Existing automated `InstallationActivityGateTests` cover ordered admission, failure recovery and verification of tracked child processes. Automated results and packaged timing evidence have separate receipts.

Retain the session evidence directory locally and each `Recovery-*` probe directory printed by PowerShell. A probe receipt marks fixture behavior and operator observations. Evaluate the matching desktop status, version and process evidence before marking a checkpoint passed.
