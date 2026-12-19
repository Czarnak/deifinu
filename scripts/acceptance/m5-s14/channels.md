# S14c update channels and version ordering

Run on the primary PC as the designated test account in an ordinary PowerShell window. Use a fresh rc.5 installation for defaults, ordering and the rc.6 upgrade. Reset the test profile between that session and the local final upgrade. See the [S14 kit instructions](README.md) for kit verification and profile reset.

## Set up the evidence and install rc.5

Run the block below once per session, changing `$run` to `LocalFinal` for the second session. It verifies the kit, records the pre-install inventory and starts the verified rc.5 Setup. Finish Setup normally. Save screenshots of the named checkpoints under the printed evidence folder, or add the observed version, status text and enabled controls to `observations.txt` there.

```powershell
$ErrorActionPreference = 'Stop'
$run = 'Channels'
$kit = 'C:\Users\Public\DeifinuAcceptance-rc5-rc6'
$pwsh = Join-Path $kit 'powershell\pwsh.exe'
$inventoryScript = Join-Path $kit 'test-upgrade.ps1'
& $pwsh -NoProfile -File (Join-Path $kit 's14\Test-S14Kit.ps1')
if ($LASTEXITCODE -ne 0) { throw 'S14 kit verification failed.' }
$manifest = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json
$local = [Environment]::GetFolderPath('LocalApplicationData')
$install = Join-Path $local 'DeifinuDesktop'
$app = Join-Path $install 'current\Deifinu.exe'
$evidence = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'DeifinuUpgradeEvidence'
$session = Join-Path $evidence ('S14-' + $run + '-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -Path $session -ItemType Directory -ErrorAction Stop | Out-Null
function Save-ChannelState([string]$Label, [string]$ExpectedVersion) {
    $snapshot = & $pwsh -NoProfile -File $inventoryScript
    if ($LASTEXITCODE -ne 0) { throw 'Could not inventory this profile.' }
    $snapshot | Set-Content -LiteralPath (Join-Path $session "$Label.json") -Encoding UTF8
    $state = $snapshot | ConvertFrom-Json
    if ($ExpectedVersion -and $state.installedVersion -cne $ExpectedVersion) {
        throw "Expected $ExpectedVersion at $Label. Keep the evidence and stop."
    }
    return $state
}
$before = Save-ChannelState 'before-setup'
if ($before.sid -cne $manifest.expectedSid -or @($before.processes).Count -ne 0 -or
    @($before.roots.PSObject.Properties | Where-Object { $_.Value.status -cne 'Absent' }).Count -ne 0) {
    throw 'The target account or fresh profile check failed. Keep the evidence and stop.'
}
$session
Start-Process -FilePath (Join-Path $kit $manifest.setup) -Wait
```

If the desktop did not open, launch `Start-Process -FilePath $app`. Run `Save-ChannelState 'after-setup' '0.1.0-rc.5' | Out-Null`.

## Defaults and prerelease behavior on the rc.5 installation

1. Open **About and updates**. Record **Update source** as **None**, **Include prereleases** cleared and **Check for updates at startup** checked. **Check now** should be disabled while the source is **None**. Change the startup setting off and on while still at **None** and confirm the source and prerelease preference stay unchanged.
2. Select **Trusted folder or network share**, choose `C:\Users\Public\DeifinuAcceptance-rc5-rc6\feeds\full-only`, leave **Include prereleases** cleared and choose **Check now**. Expect no offer and no enabled Download or Restart action. This folder contains only the rc.6 beta full package.
3. Select **Include prereleases**. Verify that rc.6 is offered. Clear **Check for updates at startup**, close Deifinu normally and relaunch with `Start-Process -FilePath $app`. Open **About and updates** without selecting **Check now**. Expect no offer yet, with source and prerelease opt-in still set. Select **Check now** and expect the rc.6 offer. Enable startup checks, close and relaunch again. Open **About and updates** without selecting **Check now**. Expect the rc.6 offer from the startup check. Save both observations.
4. Finish the ordering checks below while on rc.5. Return to `feeds\full-only`, keep **Include prereleases** checked, select **Check now**, then **Download** and wait for the ready status. Run `Save-ChannelState 'rc6-ready' '0.1.0-rc.5' | Out-Null`. Close Deifinu normally and relaunch with `Start-Process -FilePath $app`. Run `Save-ChannelState 'ordinary-relaunch' '0.1.0-rc.5' | Out-Null`.
5. On rc.5, check and choose **Download** again if needed to revalidate the cached package. Wait for the ready status. Clear **Include prereleases** without closing the app. Expect the ready offer to disappear or become inapplicable and **Restart to update** to be disabled. Run `Save-ChannelState 'prerelease-opt-out' '0.1.0-rc.5' | Out-Null`.
6. Enable **Include prereleases**, select **Check now** then **Download** to revalidate the offer. Confirm the ready status and choose **Restart to update**. Wait for Deifinu to reopen and run `Save-ChannelState 'after-rc6-restart' '0.1.0-rc.6' | Out-Null`. Clear **Include prereleases**, select **Check now** and verify no downgrade offer. Run `Save-ChannelState 'rc6-after-opt-out' '0.1.0-rc.6' | Out-Null`.

### Check-only ordering scenarios

Use the fresh rc.5 installation with **Include prereleases** checked. These three folders contain small metadata fixtures. Use **Check now** only. Save the displayed offer after each check. Change the trusted folder using the full paths below.

| Trusted folder | Expected offer |
| --- | --- |
| `C:\Users\Public\DeifinuAcceptance-rc5-rc6\feeds\order-rc` | Prerelease `0.1.0-rc.10` from the beta index containing rc.9 and rc.10 |
| `C:\Users\Public\DeifinuAcceptance-rc5-rc6\feeds\order-final` | Version `0.1.0` from the stable index, with rc.9 and rc.10 in the beta index |
| `C:\Users\Public\DeifinuAcceptance-rc5-rc6\feeds\order-higher-final` | Version `0.2.0` from the stable index, with `0.2.0-rc.1` in the beta index |

## Real local final and higher prerelease upgrades

After the first session, close Deifinu, uninstall and reset the verified test profile using the [S14 kit instructions](README.md). Run the setup block again using `$run = 'LocalFinal'`. The local feed was built for these tests from the same source with versioned local packages. Keep it separate from the verified RC pair used for the TIA acceptance.

1. Open **About and updates** and leave **Include prereleases** cleared. Select **Trusted folder or network share** and choose `C:\Users\Public\DeifinuAcceptance-rc5-rc6\feeds\local-channels`. Select **Check now**. Expect **Version 0.1.0 is available**. Select **Download** and wait for the ready status. Run `Save-ChannelState 'final-ready' '0.1.0-rc.5' | Out-Null`. Select **Restart to update** and run `Save-ChannelState 'after-final-restart' '0.1.0' | Out-Null` after relaunch.
2. Leave prereleases off and select **Check now**. Expect up to date at `0.1.0`, without a prerelease offer. Select **Include prereleases**, then **Check now**. Expect **Prerelease 0.2.0-rc.1 is available**. Select **Download**, wait for the ready status and run `Save-ChannelState 'higher-prerelease-ready' '0.1.0' | Out-Null`. Select **Restart to update** and run `Save-ChannelState 'after-higher-prerelease-restart' '0.2.0-rc.1' | Out-Null` after relaunch.
3. Clear **Include prereleases** and select **Check now**. Expect no downgrade to the available `0.1.0` final package. Run `Save-ChannelState 'higher-prerelease-after-opt-out' '0.2.0-rc.1' | Out-Null`.
4. Set the update source to **None**, close Deifinu, uninstall and reset the verified test profile. Keep the evidence folder for both sessions and the kit verification output.
