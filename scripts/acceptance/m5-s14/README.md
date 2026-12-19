# M5 Windows acceptance follow-up

Run on the primary PC as the designated test account in a regular PowerShell
window. Keep the two verified candidates and all test evidence available for
follow-up. The three basic package-route runs are already recorded in
[upgrade results](upgrade-results.md).

Use this guide after the follow-up kit has been assembled and checksummed.
The real local channel fixtures still need to be built. The existing kit
continues to contain the three inputs used for the completed runs.

## Start here

Switch to the test account and open PowerShell in the acceptance kit folder.
Run both read-only checks from that directory.

```powershell
& .\powershell\pwsh.exe -NoProfile -File .\s14\Test-S14Kit.ps1
if ($LASTEXITCODE -ne 0) { throw 'Kit verification failed. Share the error before continuing.' }
& .\powershell\pwsh.exe -NoProfile -File .\test-upgrade.ps1
```

For a fresh run, the process list should be empty and the known installation,
settings and development roots should be absent. If the inventory shows a
conflict, retain the output and stop before Setup or changing any profile data.
Run one case at a time and keep any result, including unexpected outcomes,
under the `DeifinuUpgradeEvidence` directory in the test profile.

## Run order

1. Follow [installation lifecycle](lifecycle.md). Take the observations in
   [worker identity](worker.md) at the named points in that lifecycle run.
2. Follow [update channels and version ordering](channels.md) from independent
   clean installations.
3. Follow [update recovery](recovery.md). Run each case against disposable
   test state. The guide identifies the cases needing a controllable source
   or overlap with a real operation.
4. Follow [network and offline observations](network-offline.md) on the same
   installation for both network conditions.

Keep the observed results and evidence directories for review before the
live TIA session. Use the original private rc.5 and rc.6 candidate pair for
that session.

## Reset between clean installations

Use the case-specific cleanup if the guide provides one. Otherwise, after
recording the results, close Deifinu and uninstall only the test installation
through **Settings → Apps → Installed apps**. Wait for the installation
directory to disappear. Open a fresh PowerShell window in the kit directory
and run the block below. When prompted, paste the full path of the evidence
directory printed by the case. Its `before-setup.json` must be the inventory
from before that installation.

```powershell
$ErrorActionPreference = 'Stop'
$kit = (Get-Location).Path
$pwsh = Join-Path $kit 'powershell\pwsh.exe'
$inventory = Join-Path $kit 'test-upgrade.ps1'
$run = Get-Item -LiteralPath (Read-Host 'Evidence directory for this run')
$evidence = Get-Item -LiteralPath (Join-Path $env:USERPROFILE 'DeifinuUpgradeEvidence')
if (!$run.PSIsContainer -or $run.Parent.FullName -ine $evidence.FullName -or
    (($run.Attributes -bor $evidence.Attributes) -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Select an ordinary evidence directory directly under DeifinuUpgradeEvidence.'
}
$before = Get-Content -Raw -LiteralPath (Join-Path $run.FullName 'before-setup.json') | ConvertFrom-Json
$afterJson = & $pwsh -NoProfile -File $inventory
if ($LASTEXITCODE -ne 0) { throw 'Post-uninstall inventory failed.' }
$afterJson | Out-File -LiteralPath (Join-Path $run.FullName 'after-uninstall.json') -Encoding utf8 -NoClobber
$after = $afterJson | ConvertFrom-Json
$manifest = Get-Content -Raw -LiteralPath (Join-Path $kit 'acceptance-kit.json') | ConvertFrom-Json
if ($before.sid -cne $manifest.expectedSid -or $after.sid -cne $manifest.expectedSid -or
    $after.roots.Install.status -cne 'Absent' -or @($after.processes).Count -ne 0 -or
    $before.userPath.kind -cne $after.userPath.kind -or $before.userPath.sha256 -cne $after.userPath.sha256) {
    throw 'Account, uninstall, or PATH verification failed. Keep the evidence and stop.'
}
if ($after.roots.Settings.status -ceq 'Present') {
    $settings = Get-Item -LiteralPath $after.roots.Settings.path -Force
    $destination = Join-Path $run.FullName 'retained-settings'
    if ($before.roots.Settings.status -cne 'Absent' -or $after.roots.Settings.ownerSid -cne $manifest.expectedSid -or
        ($settings.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $settings.FullName -Force -Recurse |
            Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } | Select-Object -First 1) -or
        $settings.PSDrive.Root -ine $run.PSDrive.Root -or (Test-Path -LiteralPath $destination)) {
        throw 'Retained settings could not be verified as test-owned. Stop before moving them.'
    }
    [IO.Directory]::Move($settings.FullName, $destination)
} elseif ($after.roots.Settings.status -cne 'Absent') {
    throw 'Settings state could not be verified.'
}
& $pwsh -NoProfile -File $inventory
```

The final inventory should show a clean profile for the next run. Keep the
receipt and retained settings with this run. If PATH differs from the baseline,
send the two inventories for review before changing PATH or proceeding.
