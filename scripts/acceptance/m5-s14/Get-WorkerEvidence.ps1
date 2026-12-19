#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^rc[56]-(?:app|cli)(?:-reinstall)?$')]
    [string]$Label,
    [ValidateRange(1, 180)]
    [int]$TimeoutSeconds = 90
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$kit = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $kit 'acceptance-kit.json') -Raw | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$session = (Get-Process -Id $PID).SessionId
if ($identity.User.Value -cne $manifest.expectedSid -or $session -eq 0 -or
    ![Environment]::UserInteractive -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Use this collector in the designated interactive, non-elevated acceptance profile.'
}

$dataRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'DeifinuDesktop'
$current = Join-Path $dataRoot 'current'
$workerRoot = Join-Path $dataRoot 'worker'
$workerLock = Join-Path $current 'worker.lock'
$applicationManifest = Join-Path $current 'sq.version'
$applicationVersion = $Label.Split('-')[0].Replace('rc', '0.1.0-rc.')
[xml]$application = Get-Content -LiteralPath $applicationManifest -Raw
if ($application.package.metadata.id -cne 'DeifinuDesktop' -or
    $application.package.metadata.version -cne $applicationVersion) {
    throw "Expected installed manifest version $applicationVersion."
}

$lock = Get-Content -LiteralPath $workerLock -Raw | ConvertFrom-Json
$lockHash = (Get-FileHash -LiteralPath $workerLock).Hash.ToLowerInvariant()
$hostName = if ($Label -like '*-cli*') { 'deifinu-cli' } else { 'Deifinu' }
$hostPath = Join-Path $current "$hostName.exe"
$preexisting = @(Get-Process -Name Deifinu.Worker -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session)
if ($preexisting.Count -gt 0) {
    throw 'A worker is already running in this session. Close the other test work normally before starting observation.'
}

# Read the executable image from the live OS process. Do not infer it from the ping reply or the cache name.
$sample = $null
$watch = [Diagnostics.Stopwatch]::StartNew()
Write-Host "Watching for $Label. Run the explicit check in the other window now."
while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds -and $null -eq $sample) {
    foreach ($process in [Diagnostics.Process]::GetProcessesByName('Deifinu.Worker')) {
        try {
            if ($process.SessionId -ne $session) { continue }
            $executable = $process.MainModule.FileName
            if (![IO.Path]::IsPathFullyQualified($executable)) { continue }
            $parent = $process.Parent
            if ($null -eq $parent) { continue }
            try {
                $observedHost = $parent.MainModule.FileName
                $observedHostPid = $parent.Id
            } finally {
                $parent.Dispose()
            }
            $sample = [ordered]@{
                pid = $process.Id
                executable = $executable
                parentPid = $observedHostPid
                parentExecutable = $observedHost
                observedUtc = [DateTime]::UtcNow.ToString('o')
            }
        } catch [InvalidOperationException] {
            # A short-lived worker can exit during sampling.
        } catch [ComponentModel.Win32Exception] {
            if (!$process.HasExited) { throw }
        } finally {
            $process.Dispose()
        }
    }
    if ($null -eq $sample) { [Threading.Thread]::Sleep(10) }
}
if ($null -eq $sample) {
    throw 'No live worker and parent images were observed. Repeat the explicit check with the observer already running. A ping reply alone does not establish process identity.'
}
if ($sample.parentExecutable -ine $hostPath) {
    throw "The observed worker started from '$($sample.parentExecutable)' rather than '$hostPath'."
}

$workerDirectory = Split-Path -Parent $sample.executable
if ((Split-Path -Parent $workerDirectory) -ine $workerRoot -or
    (Split-Path -Leaf $workerDirectory) -cnotmatch '^[0-9a-f]{64}$') {
    throw "The observed worker started outside a content-addressed folder of the installed data root: '$($sample.executable)'."
}
foreach ($directory in $dataRoot, $workerRoot, $workerDirectory) {
    if ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Unexpected reparse point at '$directory'."
    }
}

$expected = @{}
foreach ($entry in $lock.files) {
    if ($entry.path -notmatch '^[a-zA-Z0-9_.-]+$' -or $entry.sha256 -cnotmatch '^[a-f0-9]{64}$') {
        throw 'Unexpected path or SHA-256 in the installed worker lock.'
    }
    $expected.Add($entry.path, $entry.sha256)
}
$observed = @(Get-ChildItem -LiteralPath $workerDirectory -Force | Sort-Object Name)
if ($observed.Count -ne $expected.Count) { throw 'Worker cache file count differs from the installed lock.' }
$files = foreach ($file in $observed) {
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !$expected.ContainsKey($file.Name)) {
        throw "Unexpected worker cache entry '$($file.Name)'."
    }
    $sha256 = (Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant()
    if ($sha256 -cne $expected[$file.Name]) { throw "Worker cache SHA-256 differs for '$($file.Name)'." }
    [ordered]@{ name = $file.Name; sha256 = $sha256; length = $file.Length; lastWriteTimeUtc = $file.LastWriteTimeUtc.ToString('o') }
}

$image = Get-Item -LiteralPath $sample.executable
$pinnedUtc = [DateTimeOffset]::Parse('2000-01-01T00:00:00Z').UtcDateTime
if ($image.LastWriteTimeUtc -ne $pinnedUtc) { throw 'The worker executable mtime differs from the pinned UTC value.' }
$workerVersion = ($image.VersionInfo.ProductVersion -split '\+', 2)[0]
if ($workerVersion -cne $lock.workerVersion) { throw 'The observed worker version differs from the installed worker lock.' }

ConvertTo-Json -Depth 6 -InputObject ([ordered]@{
    label = $Label
    sid = $identity.User.Value
    session = $session
    mode = 'Installed'
    dataRoot = $dataRoot
    applicationVersion = $applicationVersion
    worker = $sample
    workerVersion = $workerVersion
    workerLockSha256 = $lockHash
    workerExecutableLastWriteTimeUtc = $image.LastWriteTimeUtc.ToString('o')
    files = @($files)
})
