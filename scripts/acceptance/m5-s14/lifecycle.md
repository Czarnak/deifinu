# Installation and data lifecycle for rc.5 and rc.6

Use the designated disposable account in an ordinary PowerShell window. Run these checkpoints in order and record the actual outcome at each one. Stop on a failed check, unexpected existing state, account mismatch, or unexpected Windows prompt. Keep Windows protections enabled. Keep the evidence in the test profile.

## 1. Start a fresh lifecycle run

Open the kit's `s14` folder, right-click empty space and choose **Open in Terminal**, then run the following in PowerShell. Keep this window open for the later commands.

```powershell
$ErrorActionPreference = 'Stop'
$s14 = (Get-Location).Path
$kit = Split-Path -Parent $s14
$pwsh = Join-Path $kit 'powershell\pwsh.exe'
$test = Join-Path $kit 'test-upgrade.ps1'
& $pwsh -NoProfile -File (Join-Path $s14 'Test-S14Kit.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Kit verification failed.' }
$kitData = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json
$additions = Get-Content -LiteralPath (Join-Path $s14 'kit-additions.json') -Raw | ConvertFrom-Json
$kitFiles = @($kitData.files) + @($additions.files)
$inventory = & $pwsh -NoProfile -File $test | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($LASTEXITCODE -ne 0 -or $inventory.sid -cne $kitData.expectedSid -or
    ![Environment]::UserInteractive -or $inventory.session -eq 0 -or
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
    @($inventory.roots.PSObject.Properties.Value | Where-Object status -ne 'Absent').Count -or
    @($inventory.processes).Count) { throw 'A fresh, idle acceptance profile is required.' }
$run = Join-Path $env:USERPROFILE "DeifinuUpgradeEvidence\$(Get-Date -Format yyyyMMdd-HHmmss)-S14-Lifecycle"
$null = New-Item -ItemType Directory -Path $run
$local = $inventory.roots.Install.path
$legacy = $inventory.roots.Legacy.path
$dev = $inventory.roots.Development.path
$settings = $inventory.roots.Settings.path
$current = Join-Path $local 'current'
$cli = Join-Path $current 'deifinu-cli.exe'
$preferenceName = 'default-faceplate-registry.json'
$setup5 = Join-Path $kit $kitData.setup
$setup6 = Join-Path $kit 'installers\DeifinuDesktop-rc6-Setup.exe'
$feed = Join-Path $kit 'feeds\full-only'

function Save-Inventory([string]$Name) {
    & $pwsh -NoProfile -File $test | Out-File -LiteralPath (Join-Path $run "$Name.json") -NoClobber
    if ($LASTEXITCODE -ne 0) { throw 'Inventory failed.' }
}
function Get-TestFileInventory([string]$Directory) {
    Get-ChildItem -LiteralPath $Directory -Recurse -Force -File |
        Sort-Object FullName | ForEach-Object {
            [pscustomobject]@{
                path = [IO.Path]::GetRelativePath($Directory, $_.FullName)
                sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash
            }
        }
}
function Invoke-TestSetup([string]$Path) {
    $relative = [IO.Path]::GetRelativePath($kit, $Path).Replace('\', '/')
    $record = @($kitFiles | Where-Object path -CEQ $relative)
    if ($record.Count -ne 1 -or (Get-Item -LiteralPath $Path).Length -ne $record[0].size -or
        (Get-FileHash -LiteralPath $Path).Hash -ine $record[0].sha256) {
        throw "Setup did not match the protected kit manifest: '$Path'."
    }
    $result = Start-Process -FilePath $Path -WorkingDirectory (Split-Path -LiteralPath $Path) -PassThru
    try {
        if (!$result.WaitForExit(600000)) { throw 'Setup did not exit within ten minutes.' }
        if ($result.ExitCode -ne 0) { throw "Setup exited with code $($result.ExitCode)." }
    } finally { $result.Dispose() }
}
function Move-LifecycleRoot([string]$Source, [string]$EvidenceName) {
    $known = @($inventory.roots.PSObject.Properties.Value |
        Where-Object { $_.path -ieq $Source -and $_.status -ceq 'Absent' })
    $destination = Join-Path $run $EvidenceName
    $directory = Get-Item -LiteralPath $Source -Force
    if ($known.Count -ne 1 -or $Source -ieq $local -or
        $EvidenceName -cnotmatch '^[a-z0-9-]+$' -or
        !$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-Acl -LiteralPath $Source).GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $kitData.expectedSid -or
        (Get-ChildItem -LiteralPath $Source -Force -Recurse |
            Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } | Select-Object -First 1)) {
        throw "Cannot verify test ownership of '$Source'."
    }
    [IO.Directory]::Move($Source, $destination)
}

$installedRegistry = Join-Path $run 'synthetic-installed-registry'
$legacyRegistry = Join-Path $run 'synthetic-legacy-registry'
$null = New-Item -ItemType Directory -Path $installedRegistry, $legacyRegistry, $legacy
'Synthetic acceptance marker' | Set-Content -LiteralPath (Join-Path $legacy 'test-owned.txt')
$legacyRegistry | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $legacy $preferenceName)
'Synthetic external registry marker' | Set-Content -LiteralPath (Join-Path $installedRegistry 'test-owned.txt')
Get-TestFileInventory $legacy | ConvertTo-Json -AsArray | Set-Content -LiteralPath (Join-Path $run 'legacy-before.json')
Get-TestFileInventory $installedRegistry | ConvertTo-Json -AsArray |
    Set-Content -LiteralPath (Join-Path $run 'external-registry-before.json')
Save-Inventory 'before-setup'
Invoke-TestSetup $setup5
Save-Inventory 'after-rc5-setup'
```

In the new rc.5 window go to **VCI workspace**, expand **Faceplate registry**, choose **Choose registry folder**, select the `synthetic-installed-registry` folder under the run directory, and choose **Use as default**. Confirm that the installed preference points to that directory, the legacy fixture remains byte-identical, and no development root exists.

```powershell
Get-Content -LiteralPath (Join-Path $settings $preferenceName) -Raw
if (Test-Path -LiteralPath $dev) { throw 'Setup or installed launch created development state.' }
$legacyBefore = Get-Content -LiteralPath (Join-Path $run 'legacy-before.json') -Raw | ConvertFrom-Json
if (Compare-Object @($legacyBefore) @(Get-TestFileInventory $legacy) -Property path, sha256) {
    throw 'The installed app changed the legacy development fixture.'
}
```

Start a fresh PowerShell from the Windows Start menu after Setup. Run the following from that fresh window. Expect the resolved path to be `%LOCALAPPDATA%\DeifinuDesktop\current\deifinu-cli.exe`. Repeat this same check after upgrade and repair, recording the path and exit code each time.

```powershell
Set-Location $env:TEMP
(Get-Command deifinu-cli.exe -CommandType Application -ErrorAction Stop).Source
deifinu-cli.exe --help
$LASTEXITCODE
```

## 2. Establish two script decisions and verify upgrade persistence

1. In Deifinu open the kit folder `s14\fixtures\script-demo.deifinu` using **Open bundle**. Select **Run**, choose **Allow scripts**, and verify Run activates.
2. Open `s14\fixtures\script-demo-deny.deifinu` separately. Select **Run**, then **Keep Inspect**. Verify that **Script permission is denied for this bundle** appears. The second fixture has distinct script content so it receives a separate decision.
3. Perform the rc.5 App and CLI observations in [worker.md](worker.md). Leave rc.5 installed for the next checkpoint. If a probe launched successfully but a worker image was missed, repeat that explicit probe with the observer running.
4. Open **About and updates**, choose **Trusted folder or network share**, enter the `$feed` directory printed by `$feed`, and enable **Include prereleases**. Choose **Check now**, then **Download**. After download completes, choose **Restart to update**. Expect rc.6 in the installed app. Run `Save-Inventory 'after-rc6-update'` in the first shell.
5. Reopen each bundle. The allowed fixture should enter Run after you request it without a permission prompt. The denied fixture should offer **Review script permission** instead of Run. Keep the saved deny decision.
6. Go to **VCI workspace** and verify that the synthetic installed registry is still the default. Run the rc.6 App and CLI observations in [worker.md](worker.md).

Archive receipts and the remembered **Save the project after compiling** checkbox need an approved synthetic live **Read from TIA Portal** on the TIA machine. After the read, export the actual archive and record whether reopening the exact archive supplies provenance. To exercise the remembered checkbox, open the compile confirmation, change the checkbox and cancel the confirmation before any compile or save. Repeat both observations across the update. A separately approved uninstall and reinstall or a clean test profile can then prove the checkbox resets and the receipt is absent. Use the same archive bytes and a script hash with no explicit allow decision for the receipt check.

## 3. Repair, uninstall and reinstall with retained settings

Close the app and leave the first PowerShell open. Temporarily move one installed documentation file from this test installation into the run evidence directory, then run the same-version rc.6 Setup. If Setup exits successfully and the file does not return with the same hash, report the repair as unverified. Keep the relocated file and stop before uninstalling.

```powershell
$file = Join-Path $current 'THIRD-PARTY-NOTICES.txt'
$backup = Join-Path $run 'rc6-pre-repair-notices.txt'
$expectedHash = (Get-FileHash -LiteralPath $file).Hash
if ((Test-Path -LiteralPath $backup) -or
    @((& $pwsh -NoProfile -File $test | ConvertFrom-Json).processes).Count) {
    throw 'Close the app and CLI first and use a new repair evidence path.'
}
Move-Item -LiteralPath $file -Destination $backup
Invoke-TestSetup $setup6
if (!(Test-Path -LiteralPath $file) -or (Get-FileHash -LiteralPath $file).Hash -cne $expectedHash) {
    throw 'Setup did not demonstrate same-version repair. The original file is in the run directory.'
}
Save-Inventory 'after-rc6-repair'
```

Perform the fresh-shell CLI check and confirm that the default registry and both decisions still hold. Close Deifinu. Use **Windows Settings → Apps → Installed apps → Deifinu → Uninstall**. Wait until `$local` is absent before proceeding. Keep `$settings` in place for the reinstall.

```powershell
Save-Inventory 'after-first-uninstall'
$before = Get-Content -LiteralPath (Join-Path $run 'before-setup.json') -Raw | ConvertFrom-Json
$after = Get-Content -LiteralPath (Join-Path $run 'after-first-uninstall.json') -Raw | ConvertFrom-Json
if ($after.roots.Install.status -cne 'Absent' -or
    $after.userPath.kind -cne $before.userPath.kind -or $after.userPath.sha256 -cne $before.userPath.sha256) {
    throw 'The installation or the exact user PATH has not returned to baseline.'
}
if ((Get-Content -LiteralPath (Join-Path $settings $preferenceName) -Raw | ConvertFrom-Json) -ine $installedRegistry) {
    throw 'Uninstall did not retain the installed registry preference.'
}
$registryBefore = Get-Content -LiteralPath (Join-Path $run 'external-registry-before.json') -Raw | ConvertFrom-Json
if (Compare-Object @($registryBefore) @(Get-TestFileInventory $installedRegistry) -Property path, sha256) {
    throw 'The external registry fixture changed.'
}
Invoke-TestSetup $setup6
Save-Inventory 'after-rc6-reinstall'
```

Confirm the stored registry loads, each fixture prompts again when you first request Run, and the fresh-shell CLI path is valid. Perform the rc.6 reinstall App and CLI observations in [worker.md](worker.md). Close Deifinu. If present, copy `$local\logs` and the updater logs into separate folders inside `$run` before uninstalling. Use Windows Settings to uninstall the test installation a second time. Run `Save-Inventory 'after-second-uninstall'` after the install root disappears. Repeat the PATH, retained preference, and external registry comparisons using that receipt.

## 4. Exercise development migration separately

With the test app uninstalled, copy the rc.5 portable distribution's `current` directory to a new directory inside this run. That isolated copy has the same binaries and no parent installation manifest layout or portable marker, so it takes the development path. Use the CLI first and verify only the known preference is copied and its destination is distinct from the installed preference.

```powershell
$readonlyPortable = Join-Path $kit 'installers\portable-rc5-readonly'
$devCopy = Join-Path $run 'development-probe'
if ((Test-Path -LiteralPath $dev) -or (Test-Path -LiteralPath $devCopy)) {
    throw 'Use an empty development-test destination.'
}
Copy-Item -LiteralPath (Join-Path $readonlyPortable 'current') -Destination $devCopy -Recurse
& (Join-Path $devCopy 'deifinu-cli.exe') --help
if ($LASTEXITCODE -ne 0) { throw 'The development CLI returned an error.' }
$legacyHash = (Get-FileHash -LiteralPath (Join-Path $legacy $preferenceName)).Hash
$devPreference = Join-Path $dev $preferenceName
if ((Get-FileHash -LiteralPath $devPreference).Hash -cne $legacyHash -or
    (Test-Path -LiteralPath (Join-Path $dev 'test-owned.txt'))) {
    throw 'Development migration copied the wrong data.'
}
if ((Get-Content -LiteralPath (Join-Path $settings $preferenceName) -Raw | ConvertFrom-Json) -ine $installedRegistry) {
    throw 'Development migration changed the retained installed preference.'
}
```

For the desktop-first control, run the following. After launch check the same preference hash and absence of the marker. Close the development app before the second block.

```powershell
Move-LifecycleRoot $dev 'development-cli-first'
Start-Process -FilePath (Join-Path $devCopy 'Deifinu.exe')
```

Set a distinct development preference as a known test conflict. Confirm the next development CLI launch preserves it and leaves the original legacy bytes intact.

```powershell
$installedRegistry | ConvertTo-Json | Set-Content -LiteralPath $devPreference
$conflictHash = (Get-FileHash -LiteralPath $devPreference).Hash
& (Join-Path $devCopy 'deifinu-cli.exe') --help
if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $devPreference).Hash -cne $conflictHash -or
    (Get-FileHash -LiteralPath (Join-Path $legacy $preferenceName)).Hash -cne $legacyHash) {
    throw 'Development migration failed to preserve the conflicting preference or the legacy source.'
}
```

The migration tests in the repository cover cases such as a blocked publication followed by a retry.

## 5. Exercise writable and read-only portable roots

Keep the test installation uninstalled. Save `Save-Inventory 'before-portable'`. Copy the protected kit's portable directory to a fresh directory inside this run. The protected original is the read-only test and must stay byte-identical.

```powershell
$portable = Join-Path $run 'portable-writable'
if (Test-Path -LiteralPath $portable) { throw 'Portable target already exists.' }
Copy-Item -LiteralPath $readonlyPortable -Destination $portable -Recurse
if (!(Test-Path -LiteralPath (Join-Path $portable '.portable') -PathType Leaf)) { throw 'Portable marker missing.' }
& (Join-Path $portable 'current\deifinu-cli.exe') --help
if ($LASTEXITCODE -ne 0) { throw 'The writable portable CLI failed.' }
Start-Process -FilePath (Join-Path $portable 'Deifinu.exe')
```

Set the synthetic installed registry independently in the portable app and verify its preference file now lives under `$portable\data`. Repeat the full-only update actions from checkpoint 2 against the writable portable copy. Verify the app reports rc.6, `$portable\.portable` remains present, the portable preference remains, and the explicit portable CLI resolves inside the same directory. Check `$portable\current\sq.version` for rc.6 after restart.

Close the writable app. Run the protected portable CLI, then launch the protected portable app. Expect the CLI to return an error and both hosts to give a recovery message about moving the portable build to a writable folder.

```powershell
& (Join-Path $readonlyPortable 'current\deifinu-cli.exe') --help
$LASTEXITCODE
Start-Process -FilePath (Join-Path $readonlyPortable 'current\Deifinu.exe')
Save-Inventory 'after-portable'
```

Verify `$readonlyPortable\data` and `$local` are absent. Compare `before-portable.json` and `after-portable.json` for the same PATH kind and SHA-256. Recheck the retained installed preference and external registry inventory. Keep the writable copy in the run directory with the evidence. Close all test windows, then move the verified test-created settings, legacy and development directories into the run directory.

```powershell
Move-LifecycleRoot $settings 'retained-settings'
Move-LifecycleRoot $legacy 'synthetic-legacy-profile'
Move-LifecycleRoot $dev 'development-desktop-first'
```

## 6. Run the pre-existing equivalent PATH case

Use a fresh baseline with the app uninstalled and the test-created data from the earlier checkpoints moved into the run directory. Continue in the lifecycle PowerShell window where the variables and functions were defined. The commands make one deliberate reversible user PATH change for this test. They save the original raw text and value type in the private evidence directory.

```powershell
$currentInventory = & $pwsh -NoProfile -File $test | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $currentInventory.sid -cne $kitData.expectedSid -or
    @($currentInventory.roots.PSObject.Properties.Value | Where-Object status -ne 'Absent').Count -or
    @($currentInventory.processes).Count) { throw 'A fresh, idle acceptance profile is required.' }
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$rawOption = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
try {
    if ($null -eq $key -or 'Path' -notin $key.GetValueNames()) { throw 'Expected an existing user PATH.' }
    $kind = $key.GetValueKind('Path')
    if ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
        $fixtureEntry = '%LOCALAPPDATA%\DeifinuDesktop\current\'
    } elseif ($kind -eq [Microsoft.Win32.RegistryValueKind]::String) {
        $fixtureEntry = "$current\"
    } else { throw 'Expected string or expandable string user PATH.' }
    $raw = $key.GetValue('Path', $null, $rawOption)
    foreach ($entry in $raw -split ';') {
        $expanded = if ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
            [Environment]::ExpandEnvironmentVariables($entry)
        } else { $entry }
        if ($expanded.Trim().Trim('"').TrimEnd('\', '/') -ieq $current) {
            throw 'Test account PATH already contains an equivalent CLI entry.'
        }
    }
    $seeded = if ($raw.Length) { "$raw;$fixtureEntry" } else { $fixtureEntry }
    @{ raw = $raw; kind = "$kind"; seeded = $seeded } | ConvertTo-Json |
        Out-File -LiteralPath (Join-Path $run 'equivalent-path-private-backup.json') -NoClobber
    $key.SetValue('Path', $seeded, $kind)
    Save-Inventory 'equivalent-path-seeded'
    Invoke-TestSetup $setup5
    Save-Inventory 'equivalent-path-installed'
    if ($key.GetValueKind('Path') -ne $kind -or $key.GetValue('Path', $null, $rawOption) -cne $seeded) {
        throw 'Setup modified a user-owned equivalent PATH entry.'
    }
    Write-Host 'Close Deifinu, uninstall the test installation through Windows Settings, and wait for the installation directory to disappear.'
    if ((Read-Host 'Type UNINSTALLED to verify and restore the original user PATH') -cne 'UNINSTALLED' -or
        (Test-Path -LiteralPath $local)) { throw 'Uninstall was not confirmed. Preserve the private PATH backup.' }
    Save-Inventory 'equivalent-path-uninstalled'
    if ($key.GetValueKind('Path') -ne $kind -or $key.GetValue('Path', $null, $rawOption) -cne $seeded) {
        throw 'Uninstall modified PATH. Preserve the private backup and stop for review.'
    }
    $key.SetValue('Path', $raw, $kind)
    Save-Inventory 'equivalent-path-restored'
} finally {
    if ($null -ne $key) { $key.Dispose() }
}
```

Compare `equivalent-path-restored.json` with `before-setup.json` for the original PATH kind and hash. If a checkpoint stopped before restoration, keep the backup and ask for review. After a successful restoration, move any test settings remaining from this case into the run directory with `Move-LifecycleRoot $settings 'retained-settings-equivalent-path'`. Sign out and sign back in to refresh the environment inherited by new shells. Keep the account's raw PATH backup private.

Capture only genuine installer or SmartScreen windows that actually appeared. Record the installer name, SHA-256, observation and outcome under the run directory. If no such window appeared, record it as unobserved. Capture any separate owner-account evidence during the explicitly attended primary-PC installation.
