[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Idle', 'OnlineFirst', 'OnlineRepeat', 'OfflineFirst', 'OfflineRepeat', 'OfflineExport', 'OfflineHelp', 'UpdateCheck', 'UpdateUnavailable')]
    [string]$Phase,

    [ValidateRange(2, 600)]
    [int]$Seconds = 120,

    [ValidateRange(1, 10)]
    [int]$IntervalSeconds = 2
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-TestProcesses([uint32]$SessionId, [string]$InstallPrefix) {
    $applicationNames = @('Deifinu.exe', 'deifinu-cli.exe', 'Deifinu.Worker.exe', 'Update.exe')
    $filter = "SessionId = $SessionId AND (Name = 'Deifinu.exe' OR Name = 'deifinu-cli.exe' OR Name = 'Deifinu.Worker.exe' OR Name = 'Update.exe' OR Name = 'msedgewebview2.exe')"
    $parentQueryAvailable = $true
    try {
        $snapshot = @(Get-CimInstance Win32_Process -Filter $filter -Property Name, ProcessId, ParentProcessId, ExecutablePath, CreationDate)
    } catch {
        $parentQueryAvailable = $false
        $snapshot = @(
            foreach ($process in @(Get-Process -Name 'Deifinu', 'deifinu-cli', 'Deifinu.Worker', 'Update' -ErrorAction SilentlyContinue)) {
                if ($process.SessionId -ne $SessionId) { continue }
                try { $path = $process.Path; $created = $process.StartTime }
                catch { continue }
                if ($path -and $created) {
                    [pscustomobject]@{
                        Name = $process.ProcessName + '.exe'
                        ProcessId = $process.Id
                        ParentProcessId = $null
                        ExecutablePath = $path
                        CreationDate = $created
                    }
                }
            }
        )
    }
    $approved = @{}
    foreach ($process in $snapshot) {
        if ($process.Name -in $applicationNames -and $process.ExecutablePath -and $process.CreationDate -and
            $process.ExecutablePath.StartsWith($InstallPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $approved[[uint32]$process.ProcessId] = $process
        }
    }

    do {
        $added = $false
        foreach ($process in $snapshot) {
            $parentId = [uint32]$process.ParentProcessId
            $processId = [uint32]$process.ProcessId
            if ($process.Name -ieq 'msedgewebview2.exe' -and $process.CreationDate -and !$approved.ContainsKey($processId) -and
                $approved.ContainsKey($parentId) -and $approved[$parentId].CreationDate -le $process.CreationDate) {
                $approved[$processId] = $process
                $added = $true
            }
        }
    } while ($added)

    [ordered]@{ parentQueryAvailable = $parentQueryAvailable; processes = $approved }
}

function Read-SocketSample([hashtable]$Processes) {
    $rows = & (Join-Path $env:SystemRoot 'System32\netstat.exe') -ano
    if ($LASTEXITCODE -ne 0) { throw "Numeric socket snapshot failed. Exit code $LASTEXITCODE." }
    ConvertTo-SocketSample $Processes $rows
}

function ConvertTo-SocketSample([hashtable]$Processes, [string[]]$Rows) {
    $observedTableRows = 0
    $sockets = @(
        foreach ($row in $Rows) {
            if ($row -notmatch '^\s*(?<protocol>TCP|UDP)\s+(?<local>\S+)\s+(?<remote>\S+)\s+(?:(?<state>\S+)\s+)?(?<processId>\d+)\s*$') { continue }
            $observedTableRows++
            $processId = [uint32]$Matches['processId']
            if ($Processes.ContainsKey($processId)) {
                [ordered]@{
                    protocol = $Matches['protocol']
                    remote = $Matches['remote']
                    state = $Matches['state']
                    processId = $processId
                }
            }
        }
    )
    [ordered]@{ numericTableVisible = ($observedTableRows -gt 0); sockets = $sockets }
}

$kit = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json -AsHashtable
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sessionId = [uint32](Get-Process -Id $PID).SessionId
if (!$identity.User -or $identity.User.Value -cne $manifest.expectedSid -or
    !$sessionId -or ![Environment]::UserInteractive) {
    throw 'Run this collector in the interactive account bound to the acceptance kit.'
}

$install = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'DeifinuDesktop'
$installPrefix = $install + [IO.Path]::DirectorySeparatorChar
$app = Get-Item -LiteralPath (Join-Path $install 'current\Deifinu.exe')
$cli = Get-Item -LiteralPath (Join-Path $install 'current\deifinu-cli.exe')
$evidence = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'DeifinuUpgradeEvidence'
$null = [IO.Directory]::CreateDirectory($evidence)
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$result = Join-Path $evidence "S14f-$Phase-$stamp-$([guid]::NewGuid().ToString('N').Substring(0, 8)).jsonl"
$rowsWritten = 0
$webViewVersions = @{}
$header = [ordered]@{
    record = 'header'
    phase = $Phase
    startedUtc = [DateTime]::UtcNow.ToString('o')
    sessionId = $sessionId
    windowsVersion = [Environment]::OSVersion.Version.ToString()
    appProductVersion = $app.VersionInfo.ProductVersion
    appSha256 = (Get-FileHash -LiteralPath $app.FullName -Algorithm SHA256).Hash
    cliSha256 = (Get-FileHash -LiteralPath $cli.FullName -Algorithm SHA256).Hash
    plannedSeconds = $Seconds
    intervalSeconds = $IntervalSeconds
}
$header | ConvertTo-Json -Depth 5 -Compress | Set-Content -LiteralPath $result -Encoding UTF8
Write-Host "Collecting $Phase for $Seconds seconds. Evidence: $result"
$clock = [Diagnostics.Stopwatch]::StartNew()

do {
    $secondsElapsed = [Math]::Round($clock.Elapsed.TotalSeconds, 3)
    $observedUtc = [DateTime]::UtcNow.ToString('o')
    $processSample = Get-TestProcesses $sessionId $installPrefix
    $network = Read-SocketSample $processSample.processes
    $sample = [ordered]@{
        record = 'sample'
        observedUtc = $observedUtc
        elapsedSeconds = $secondsElapsed
        parentQueryAvailable = $processSample.parentQueryAvailable
        processes = @(
            foreach ($process in $processSample.processes.Values) {
                $runtimeVersion = $null
                if ($process.Name -ieq 'msedgewebview2.exe' -and $process.ExecutablePath) {
                    if (!$webViewVersions.ContainsKey($process.ExecutablePath)) {
                        try {
                            $webViewVersions[$process.ExecutablePath] = (Get-Item -LiteralPath $process.ExecutablePath).VersionInfo.ProductVersion
                        } catch {
                            $webViewVersions[$process.ExecutablePath] = $null
                        }
                    }
                    $runtimeVersion = $webViewVersions[$process.ExecutablePath]
                }
                [ordered]@{
                    processName = $process.Name
                    processId = $process.ProcessId
                    parentProcessId = $process.ParentProcessId
                    createdUtc = $process.CreationDate.ToUniversalTime().ToString('o')
                    webViewRuntimeVersion = $runtimeVersion
                }
            }
        )
        numericTableVisible = $network.numericTableVisible
        sockets = $network.sockets
    }
    $sample | ConvertTo-Json -Depth 5 -Compress | Add-Content -LiteralPath $result -Encoding UTF8
    $rowsWritten++
    if ($clock.Elapsed.TotalSeconds -ge $Seconds) { break }
    Start-Sleep -Seconds $IntervalSeconds
} while ($true)

[ordered]@{ record = 'complete'; sampleCount = $rowsWritten; endedUtc = [DateTime]::UtcNow.ToString('o') } |
    ConvertTo-Json -Compress | Add-Content -LiteralPath $result -Encoding UTF8
Write-Host "Saved $rowsWritten samples to $result"
