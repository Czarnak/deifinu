#Requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('CorruptFullFeed', 'HoldCli', 'HoldUpdater')]
    [string]$Probe
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-PlainItem([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "A linked path prevents the recovery probe: '$Path'."
    }
    $item
}

function Write-Receipt($Receipt) {
    ConvertTo-Json -InputObject $Receipt -Depth 6 | Set-Content -LiteralPath (Join-Path $run 'probe.json') -Encoding utf8
}

$kit = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json -AsHashtable
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($identity.User.Value -cne $manifest.expectedSid -or ![Environment]::UserInteractive -or
    (Get-Process -Id $PID).SessionId -eq 0 -or
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open ordinary interactive PowerShell under the designated disposable test account.'
}

$state = & (Join-Path $kit 'test-upgrade.ps1') | ConvertFrom-Json -AsHashtable
if ($state.installedVersion -cne $manifest.baseVersion -or $state.roots.Install.ownerSid -cne $manifest.expectedSid) {
    throw "Use an owned, verified $($manifest.baseVersion) test installation."
}
$install = (Get-PlainItem $state.roots.Install.path).FullName
$current = (Get-PlainItem (Join-Path $install 'current')).FullName
$profile = (Get-PlainItem ([Environment]::GetFolderPath('UserProfile'))).FullName
$evidence = Join-Path $profile 'DeifinuUpgradeEvidence'
$null = [IO.Directory]::CreateDirectory($evidence)
$evidence = (Get-PlainItem $evidence).FullName
if ((Get-Acl -LiteralPath $evidence).GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $manifest.expectedSid) {
    throw 'The evidence directory is not owned by the designated test account.'
}
$run = Join-Path $evidence "$(Get-Date -Format 'yyyyMMdd-HHmmss')-Recovery-$Probe-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$null = New-Item -Path $run -ItemType Directory
$receipt = [ordered]@{
    probe = $Probe; installedVersion = $state.installedVersion; startedUtc = [DateTime]::UtcNow.ToString('O'); status = 'Started'
}
Write-Receipt $receipt
Write-Host "Private evidence: $run"

try {
    switch ($Probe) {
        'CorruptFullFeed' {
            $cache = Join-Path $install "packages/DeifinuDownloads/$($manifest.fullSha256.ToUpperInvariant())/$($manifest.fullName)"
            if (Test-Path -LiteralPath $cache) { throw 'A previously staged full package would bypass this test. Start on a fresh base.' }
            $feed = Join-Path $run 'corrupt-full'
            $null = New-Item -Path $feed -ItemType Directory
            foreach ($name in 'releases.beta.json', 'deifinu-updates.beta.json', $manifest.fullName) {
                $relative = "$($manifest.scenarios.Full)/$name"
                $record = @($manifest.files | Where-Object path -CEQ $relative)
                $source = Get-PlainItem (Join-Path $kit $relative)
                if ($record.Count -ne 1 -or $source.Length -ne $record[0].size -or
                    (Get-FileHash -LiteralPath $source.FullName).Hash -ine $record[0].sha256) {
                    throw "Unexpected original kit file '$relative'."
                }
                Copy-Item -LiteralPath $source.FullName -Destination (Join-Path $feed $name)
            }
            $package = Join-Path $feed $manifest.fullName
            $stream = [IO.File]::Open($package, 'Open', 'ReadWrite', 'None')
            try {
                $original = $stream.ReadByte()
                if ($original -lt 0) { throw 'The package copy is empty.' }
                $stream.Position = 0
                $stream.WriteByte([byte]($original -bxor 1))
            } finally { $stream.Dispose() }
            $receipt.size = (Get-Item -LiteralPath $package).Length
            $receipt.expectedSha256 = $manifest.fullSha256
            $receipt.corruptSha256 = (Get-FileHash -LiteralPath $package).Hash.ToLowerInvariant()
            $receipt.feed = $feed
            if ($receipt.size -ne $manifest.fullSize -or $receipt.corruptSha256 -ceq $manifest.fullSha256) {
                throw 'The disposable full package must differ only in contents.'
            }
            Write-Host "Choose this trusted folder for the corrupt full test: $feed"
        }
        'HoldCli' {
            $fixture = Join-Path $run 'vci'
            $deviceScreens = Join-Path $fixture 'SyntheticDevice/Screens'
            $null = [IO.Directory]::CreateDirectory($deviceScreens)
            foreach ($n in 1..512) {
                [IO.File]::WriteAllText((Join-Path $deviceScreens ('Synthetic{0:D4}.screen.hmi.yml' -f $n)), "SyntheticProbe: true`n")
            }

            $start = [Diagnostics.ProcessStartInfo]::new((Get-PlainItem (Join-Path $current 'deifinu-cli.exe')).FullName)
            $start.UseShellExecute = $false
            $start.RedirectStandardOutput = $true
            $start.RedirectStandardError = $true
            foreach ($argument in 'vci', 'inventory', $fixture, '--json') { $start.ArgumentList.Add($argument) }
            $child = [Diagnostics.Process]::Start($start)
            try {
                $stderr = $child.StandardError.ReadToEndAsync()
                try {
                    # The expected diagnostics exceed the output pipe's capacity. Drain them only after the restart attempt.
                    if ($child.WaitForExit(2000)) { throw 'The CLI exited before it could act as a restart blocker.' }
                    $receipt.cliPid = $child.Id
                    Write-Receipt $receipt
                    Write-Host "CLI PID $($child.Id) is active. Attempt Restart to update in the existing desktop."
                    $receipt.operatorObservation = Read-Host 'Type the desktop status you observed, then press Enter to finish the CLI normally'
                    $receipt.cliAliveAfterAttempt = !$child.HasExited
                } finally {
                    $stdout = $child.StandardOutput.ReadToEndAsync()
                    if (!$child.WaitForExit(30000)) { throw 'The CLI did not finish after releasing its output. Retain the evidence.' }
                }
                $receipt.cliExitCode = $child.ExitCode
                $output = $stdout.GetAwaiter().GetResult()
                $diagnostics = ($output | ConvertFrom-Json -AsHashtable).diagnostics
                $receipt.syntheticDiagnostics = $diagnostics.Count
                $receipt.cliStderr = $stderr.GetAwaiter().GetResult()
                if (!$receipt.cliAliveAfterAttempt -or $receipt.cliExitCode -ne 1 -or $diagnostics.Count -lt 512) {
                    throw 'The controlled CLI run did not show the expected lifetime and synthetic diagnostics.'
                }
            } finally { $child.Dispose() }
        }
        'HoldUpdater' {
            $updater = (Get-PlainItem (Join-Path $install 'Update.exe')).FullName
            $receipt.updaterBeforeSha256 = (Get-FileHash -LiteralPath $updater).Hash
            $hold = [IO.File]::Open($updater, 'Open', 'Read', 'None')
            try {
                Write-Host 'The local updater is temporarily held open for exclusive reading.'
                $receipt.operatorObservation = Read-Host 'Attempt the staged Restart to update. Record the observed failure message, then press Enter to release the file'
            } finally { $hold.Dispose() }
            $receipt.updaterAfterSha256 = (Get-FileHash -LiteralPath $updater).Hash
            if ($receipt.updaterBeforeSha256 -cne $receipt.updaterAfterSha256) { throw 'Update.exe changed during the recovery probe.' }
        }
    }
    $receipt.status = 'ProbeCompleted'
} catch {
    $receipt.status = 'Stopped'
    $receipt.error = $_.Exception.Message
    throw
} finally {
    $receipt.finishedUtc = [DateTime]::UtcNow.ToString('O')
    Write-Receipt $receipt
}
