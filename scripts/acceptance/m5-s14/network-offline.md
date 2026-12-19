# S14f network and offline acceptance

Run this on the primary PC as the designated disposable account after the other S14 runs. Use the same verified rc.5 installation in both network conditions, with no pending update or live TIA session. Install while connected if a fresh test installation is needed. Leave Microsoft Defender SmartScreen, WebView2 SmartScreen, and policy settings as you found them.

## Set up the run

Open two regular PowerShell windows at the acceptance kit folder. Use the first for evidence and the second for the app. In the app window's PowerShell, run the following from the kit folder.

```powershell
$kit = (Get-Location).Path
$manifest = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $manifest.expectedSid) {
    throw 'Switch to the disposable test account associated with this kit.'
}
$install = Join-Path $env:LOCALAPPDATA 'DeifinuDesktop'
$app = Join-Path $install 'current\Deifinu.exe'
$cli = Join-Path $install 'current\deifinu-cli.exe'
$fixture = Join-Path $kit 's14\fixtures\script-demo.deifinu'
if (!(Test-Path -LiteralPath (Join-Path $fixture 'bundle.json') -PathType Leaf)) {
    throw 'The synthetic script bundle is missing from this kit.'
}
$run = Join-Path $env:USERPROFILE ('DeifinuUpgradeEvidence\S14f-notes-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$null = New-Item -ItemType Directory -Path $run -ErrorAction Stop
$registry = Join-Path $run 'synthetic-registry'
$null = New-Item -ItemType Directory -Path $registry -ErrorAction Stop
```

If the test installation is absent, verify that the existing kit inventory reports a clean profile before installing. Verify the setup file against the kit manifest before launching it. Record any installer or SmartScreen prompt in the S14b evidence, outside the viewer observation windows. Record an absent prompt as unobserved. Capture any S17 installer images separately under the account prescribed by S14b.

```powershell
.\powershell\pwsh.exe -NoProfile -File .\test-upgrade.ps1
# Continue only with a clean inventory and an absent installation.
$setup = Join-Path $kit $manifest.setup
$entry = @($manifest.files | Where-Object path -CEQ $manifest.setup)
if ($entry.Count -ne 1 -or (Get-Item -LiteralPath $setup).Length -ne $entry[0].size -or
    (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash -ine $entry[0].sha256) {
    throw 'The verified rc.5 Setup does not match the kit manifest.'
}
Start-Process -FilePath $setup -Wait
```

Check installed version `0.1.0-rc.5` in **About and updates**. Set **Update source** to **None**. Clear **Check for updates at startup** and **Include prereleases**, then reopen the dialog to verify all three values. Close the app normally. Use the local kit fixture, registry and evidence paths throughout. Keep issue reporting and TIA integration controls closed.

## Observe online and offline

Run the matching evidence command in the first PowerShell window shortly before each action. Each command runs for the specified time and prints its private JSONL evidence path. Wait for one collector to finish before starting the next. Save a timing note with each phase, start and stop times, result, retries, warnings and stalls.

```powershell
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase Idle -Seconds 30
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase OnlineFirst -Seconds 240
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase OnlineRepeat -Seconds 240
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase OfflineFirst -Seconds 240
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase OfflineRepeat -Seconds 240
```

1. For `Idle`, leave Deifinu closed. For each `First`, begin with a fresh disposable viewer cache. Close Deifinu and wait for its WebView2 children to stop. In the app PowerShell window, use the exact cache path below to keep the previous state in place under a unique sibling name. Use this only on the test installation whose data you just created. If your cache is already absent, leave it absent.

   ```powershell
   $webView = Join-Path $install 'WebView2'
   $session = (Get-Process -Id $PID).SessionId
   $running = @(Get-CimInstance Win32_Process -Filter "SessionId = $session" | Where-Object {
       $_.Name -in @('Deifinu.exe', 'Deifinu.Worker.exe', 'deifinu-cli.exe') -or
       ($_.Name -eq 'Update.exe' -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($install + '\', [StringComparison]::OrdinalIgnoreCase)) -or
       ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like "*$webView*")
   })
   if ($running.Count) { throw 'Close the test app, CLI, updater and viewer before resetting the test viewer cache.' }
   if (Test-Path -LiteralPath $webView) {
       $cacheItem = Get-Item -LiteralPath $webView -Force
       $installItem = Get-Item -LiteralPath $install -Force
       if (!$cacheItem.PSIsContainer -or $cacheItem.FullName -ine $webView -or
           (($cacheItem.Attributes -bor $installItem.Attributes) -band [IO.FileAttributes]::ReparsePoint)) {
           throw 'The test viewer cache path was redirected. Keep the existing directory and stop.'
       }
       Rename-Item -LiteralPath $webView -NewName ('WebView2.s14-saved-' + [guid]::NewGuid().ToString('N')) -ErrorAction Stop
   }
   ```

2. For `OnlineFirst`, `OnlineRepeat`, `OfflineFirst` and `OfflineRepeat`, start the corresponding collector, start a timer, then run `Start-Process -FilePath $app`. Record the elapsed time until the viewer accepts input. Choose **Open example** and record the time the first screen visibly renders. Navigate to another screen. Choose **Open bundle** and select the `script-demo.deifinu` fixture directory. In **Main**, choose **Run**, accept scripts for this synthetic bundle if prompted, then press and release **Hold**. In **Write log**, verify `Pressed` changes `false → true → false` from `Hold_OnDown` and `Hold_OnUp`. Record whether the example, synthetic bundle and write finished. Close the app before the next phase. Retain the cache for the repeated launch in each network condition.
3. Before `OfflineFirst`, disconnect the primary PC locally with the owner's agreement and record the actual network change. Do not disconnect from a remote session or while another account needs connectivity. Use the same installation, fixtures and controls offline. Reconnect after the offline Help and export checks and confirm connectivity is restored. If safe disconnection is unavailable, stop and mark those phases pending.

With the PC still disconnected, start the next collector and run the offline export from the second window. The fixture's source folder is a synthetic VCI workspace. The CLI writes a new archive in the run folder. Reopen that archive with **Open ZIP bundle** and verify the Main screen is usable.

```powershell
# First window
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase OfflineExport -Seconds 120
# Second window
$archive = Join-Path $run 'synthetic-reopen.deifinu'
& $cli vci bundle (Join-Path $fixture 'source\Simulator') $archive --registry $registry --zip
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $archive -PathType Leaf)) {
    throw 'Offline export did not create an archive. Preserve the console output.'
}
Get-FileHash -LiteralPath $archive -Algorithm SHA256 | Out-File -LiteralPath (Join-Path $run 'archive-hash.txt')
```

Start the `OfflineHelp` collector, open **Help** from the app menu, and verify the installed local guide opens and remains usable offline. Record the browser separately since the app passes the installed guide file to Windows. Keep any external links closed.

```powershell
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase OfflineHelp -Seconds 60
```

## Check unavailable local sources separately

Copy the verified full-only feed to the test evidence directory. In **About and updates**, choose **Trusted folder or network share**, choose this copied folder, enable **Include prereleases**, and keep startup checks off. Start `UpdateCheck` and click **Check now**. Record that rc.6 is offered. No download is needed.

```powershell
# Second window
$feedCopy = Join-Path $run 'synthetic-feed'
Copy-Item -LiteralPath (Join-Path $kit 'feeds\full-only') -Destination $feedCopy -Recurse -ErrorAction Stop
# First window
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase UpdateCheck -Seconds 60
```

Use the following block only for the test-owned feed copy created above. Start `UpdateUnavailable` from the first window. In the app, click **Check now** and record the error or timeout, then verify the app can still open the synthetic local bundle. Close the update dialog and press Enter in the second window to restore the folder. Check again to confirm recovery. Finally set **Update source** to **None** and **Include prereleases** off.

```powershell
# Second window
$held = Join-Path $run 'synthetic-feed-held'
if (!(Test-Path -LiteralPath $feedCopy -PathType Container) -or
    (Test-Path -LiteralPath $held) -or
    ((Get-Item -LiteralPath $feedCopy -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The disposable feed copy cannot be identified safely.'
}
Rename-Item -LiteralPath $feedCopy -NewName 'synthetic-feed-held' -ErrorAction Stop
try { $null = Read-Host 'Press Enter after recording the unavailable-source and offline viewer observations' }
finally { Rename-Item -LiteralPath $held -NewName 'synthetic-feed' -ErrorAction Stop }
# First window during the test
.\powershell\pwsh.exe -NoProfile -File .\s14\Get-NetworkEvidence.ps1 -Phase UpdateUnavailable -Seconds 120
```

This simulates a missing filesystem path. An actual unavailable SMB share and its timeout require a separately controlled test share. For a missing registry, use **Choose registry folder** in the **VCI workspace** panel to select the disposable `synthetic-registry`, then rename only that test folder temporarily with `Rename-Item -LiteralPath $registry -NewName 'synthetic-registry-held'`. Reopen the workspace and record how the unavailable registry is reported and whether the synthetic bundle still opens. Restore with `Rename-Item -LiteralPath (Join-Path $run 'synthetic-registry-held') -NewName 'synthetic-registry'`. Leave the registry unremembered or use **Use no registry this session** after the probe.

## Evidence and limits

Return the `S14f-*.jsonl` files together with `$run` and any private captures. Record the online or offline network condition, exact visible preferences, approximate launch and render durations, and action-level result for each trial. Compare app and CLI hashes across all phases and report any observed runtime version change. Keep installer, updater, default browser and viewer activity distinct.

The collector stores sampled numeric sockets belonging to the installed app, CLI, updater, worker and attributable WebView2 descendants in the test session. Record any worker appearing unexpectedly and any remote endpoints affecting the results. Sampling can miss transient sockets. Treat names, URLs, request contents, bytes transferred, failed attempts and SmartScreen attribution as unmeasured. A phase with no sampled socket is recorded as no socket observed when `numericTableVisible` is true. When `parentQueryAvailable` is false, the samples cover the installed Deifinu executables and WebView2 attribution remains pending. If the socket table was unavailable, leave the phase's network evidence inconclusive. The functional local-viewer and offline observations can be evaluated from the standard-user runs independently.

Record clean-machine installation, offline installation, and installation with WebView2 absent as untested under Q120. This run measures the installed app with its existing WebView2 runtime.
