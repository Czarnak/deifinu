[CmdletBinding()]
param(
    [Parameter(Mandatory)]$Context,
    [Parameter(Mandatory)][string]$Icon,
    [string]$Predecessor,
    [ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$PredecessorSha256
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Context.PSObject.Properties['NativeCliManifest'] -or
    ($Context -is [Collections.IDictionary] -and $Context.Contains('NativeCliManifest'))) {
    throw 'Native CLI staging cannot create Velopack releases.'
}

function Get-PackDigest([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

. (Join-Path $PSScriptRoot 'release-package-identity.ps1')
. (Join-Path $PSScriptRoot 'package-payload-digest.ps1')

function Write-PackJson([string]$Path, $Value) {
    $json = ($Value | ConvertTo-Json -Depth 6).Replace("`r`n", "`n") + "`n"
    $output = [IO.File]::Open($Path, [IO.FileMode]::CreateNew)
    try { $output.Write([Text.Encoding]::UTF8.GetBytes($json)) } finally { $output.Dispose() }
}

function Invoke-PinnedVelopack([string[]]$Arguments) {
    $dotnet = Get-Command dotnet -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $start = [Diagnostics.ProcessStartInfo]::new($dotnet)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    foreach ($name in @($start.Environment.Keys)) {
        if ($name.StartsWith('VPK_', [StringComparison]::OrdinalIgnoreCase)) { $null = $start.Environment.Remove($name) }
    }
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        Write-Host $stdout.GetAwaiter().GetResult()
        $errors = $stderr.GetAwaiter().GetResult()
        if ($errors) { Write-Host $errors }
        if ($process.ExitCode -ne 0) { throw "Pinned vpk command failed (exit $($process.ExitCode))." }
    } finally { $process.Dispose() }
}

if ([bool]$Predecessor -ne [bool]$PredecessorSha256) { throw 'Supply a predecessor full package and its verified SHA-256 together.' }
if (@(Get-ChildItem -LiteralPath $Context.ReleaseOutput -Force).Count) { throw 'The Velopack output directory must be empty.' }
$stagedPredecessor = $null
$deltaMode = 'None'
if ($Predecessor) {
    $inputFile = Get-Item -LiteralPath $Predecessor -Force
    if ($inputFile -isnot [IO.FileInfo] -or ($inputFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The predecessor must be an ordinary full package file.'
    }
    $stagedPredecessor = Join-Path $Context.Predecessors $inputFile.Name
    [IO.File]::Copy($inputFile.FullName, $stagedPredecessor)
    if ((Get-PackDigest $stagedPredecessor) -ine $PredecessorSha256) { throw 'The predecessor package SHA-256 does not match.' }
    Confirm-PredecessorPackage $stagedPredecessor $Context.Version $Context.Channel
    [IO.File]::Copy($stagedPredecessor, (Join-Path $Context.ReleaseOutput $inputFile.Name))
    $deltaMode = 'BestSpeed'
}

$toolRoot = Join-Path $Context.StageRoot 'vpk'
$tool = & (Join-Path $PSScriptRoot 'prepare-velopack-launcher.ps1') -AppPublish $Context.AppPublish `
    -Destination $toolRoot -VpkVersion $Context.VpkVersion -RuntimeVersion $Context.RuntimeVersion
$arguments = @(
    $tool, '--skip-updates', 'pack', '--packId', 'DeifinuDesktop', '--packTitle', 'Deifinu',
    '--mainExe', 'Deifinu.exe', '--runtime', 'win-x64', '--framework', 'webview2',
    '--packVersion', $Context.Version, '--channel', $Context.Channel, '--packDir', $Context.MergedPayload,
    '--outputDir', $Context.ReleaseOutput, '--icon', $Icon, '--releaseNotes', $Context.ReleaseNotes, '--delta', $deltaMode,
    '--noDefaultExclude'
)
Invoke-PinnedVelopack $arguments

$verify = @{
    ReleaseDirectory = $Context.ReleaseOutput
    Version = $Context.Version
    Channel = $Context.Channel
    DistributionInventory = $Context.DistributionInventory
    EvidenceDirectory = Join-Path $Context.StageRoot 'verified-artifacts'
    ExpectedLauncher = Join-Path $toolRoot 'vendor/stub_x64.exe'
    ExpectedUpdater = Join-Path $toolRoot 'vendor/update_x64.exe'
    ExpectedSetup = Join-Path $toolRoot 'vendor/setup_x64.exe'
    ExpectedIcon = $Icon
    ExpectedReleaseNotes = $Context.ReleaseNotes
}
if ($stagedPredecessor) { $verify.Predecessor = $stagedPredecessor }
$artifacts = & (Join-Path $PSScriptRoot 'verify-velopack-artifacts.ps1') @verify
if ($artifacts.Delta) {
    $reconstructed = Join-Path $verify.EvidenceDirectory 'reconstructed.nupkg'
    Invoke-PinnedVelopack @($tool, '--skip-updates', 'delta', 'patch', '--base', $stagedPredecessor,
        '--patch', $artifacts.Delta, '--output', $reconstructed)
    $actual = Get-CanonicalPackagePayloadDigest $reconstructed
    $expected = Get-CanonicalPackagePayloadDigest $artifacts.Full
    if ($actual.Sha256 -cne $expected.Sha256) {
        throw 'The delta did not reconstruct the verified full-package contents.'
    }
    Write-Host "Verified the delta reconstructs all $($expected.EntryCount) full-package file entries."

    $index = Get-Content -LiteralPath $artifacts.ReleaseIndex -Raw | ConvertFrom-Json -AsHashtable
    $delta = $index.Assets | Where-Object Type -CEQ 'Delta'
    $olderFull = $index.Assets | Where-Object FileName -CEQ ([IO.Path]::GetFileName($stagedPredecessor))
    $delta['DeifinuDelta'] = [ordered]@{
        BaseVersion = $olderFull.Version
        BaseSize = $olderFull.Size
        BaseSha256 = $PredecessorSha256.ToLowerInvariant()
        BasePayloadSha256 = (Get-CanonicalPackagePayloadDigest $stagedPredecessor).Sha256
        TargetPayloadSha256 = $expected.Sha256
    }
    $updatedIndex = Join-Path $verify.EvidenceDirectory 'releases-with-delta-metadata.json'
    Write-PackJson $updatedIndex $index
    [IO.File]::Move($updatedIndex, $artifacts.ReleaseIndex, $true)
}
$feedManifest = [ordered]@{
    schemaVersion = 1
    packageId = 'DeifinuDesktop'
    channel = $Context.Channel
    runtimeIdentifier = 'win-x64'
    indexSha256 = Get-PackDigest $artifacts.ReleaseIndex
}
$feedManifestPath = Join-Path $Context.ReleaseOutput "deifinu-updates.$($Context.Channel).json"
Write-PackJson $feedManifestPath $feedManifest

$manifestPath = Join-Path $Context.StageRoot 'current-build.json'
$builtFiles = foreach ($kind in 'Setup', 'Portable', 'Full', 'Delta') {
    if (-not $artifacts.$kind) { continue }
    $file = Get-Item -LiteralPath $artifacts.$kind
    [ordered]@{ type = $kind; name = $file.Name; size = $file.Length; sha256 = Get-PackDigest $file.FullName }
}
$manifest = [ordered]@{
    schemaVersion = 1
    packageId = 'DeifinuDesktop'
    version = $Context.Version
    channel = $Context.Channel
    runtimeIdentifier = 'win-x64'
    files = @($builtFiles)
}
Write-PackJson $manifestPath $manifest

return [pscustomobject][ordered]@{
    Artifacts = $artifacts
    UpdateManifest = $feedManifestPath
    BuildManifest = $manifestPath
}
