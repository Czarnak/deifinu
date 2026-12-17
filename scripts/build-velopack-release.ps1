[CmdletBinding()]
param(
    [Parameter(Mandatory)]$Context,
    [Parameter(Mandatory)][string]$Icon,
    [string]$Predecessor,
    [ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$PredecessorSha256
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-PackDigest([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Read-PackageIdentity([IO.Compression.ZipArchiveEntry]$Entry) {
    if ($null -eq $Entry -or $Entry.Length -eq 0 -or $Entry.Length -gt 1MB) {
        throw 'The predecessor manifest is missing or oversized.'
    }
    $stream = $Entry.Open()
    try {
        $settings = [Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
        $settings.MaxCharactersInDocument = 1MB
        $reader = [Xml.XmlReader]::Create($stream, $settings)
        try {
            $document = [Xml.XmlDocument]::new()
            $document.XmlResolver = $null
            $document.Load($reader)
            return ,$document
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

function Confirm-PredecessorPackage([string]$Package, [string]$Version, [string]$Channel) {
    $archive = [IO.Compression.ZipFile]::OpenRead($Package)
    try {
        $entries = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $archive.Entries) {
            $path = $entry.FullName.TrimEnd('/')
            $mode = ($entry.ExternalAttributes -shr 16) -band 0xF000
            if ($path -match '(^|/)(?:\.{1,2}|)(?:/|$)|[<>:"\\|?*\p{Cc}\p{Cf}]|[ .](?:/|$)' -or
                $path -match '(?i)(?:^|/)(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[./]|$)' -or
                $mode -eq 0xA000 -or ($entry.ExternalAttributes -band 0x400) -or -not $entries.Add($path)) {
                throw 'The predecessor full package has an unsafe or duplicate entry.'
            }
        }
        $nuspec = $archive.GetEntry('DeifinuDesktop.nuspec')
        $payloadManifest = $archive.GetEntry('lib/app/sq.version')
        $document = Read-PackageIdentity $nuspec
        $appDocument = Read-PackageIdentity $payloadManifest
        foreach ($item in $document, $appDocument) {
            $metadata = $item.SelectSingleNode("/*[local-name()='package']/*[local-name()='metadata']")
            if ($null -eq $metadata) { throw 'The predecessor has no package metadata.' }
            $fields = @{}
            foreach ($node in $metadata.ChildNodes) {
                if ($node.NodeType -ne [Xml.XmlNodeType]::Element) { continue }
                if ($fields.ContainsKey($node.LocalName)) { throw 'The predecessor has duplicate manifest fields.' }
                $fields.Add($node.LocalName, $node.InnerText)
            }
            if ($fields['id'] -cne 'DeifinuDesktop' -or $fields['channel'] -cne $Channel -or
                $fields['rid'] -cne 'win-x64' -or $fields['machineArchitecture'] -cne 'x64' -or
                $fields['mainExe'] -cne 'Deifinu.exe' -or $fields['os'] -cne 'win') {
                throw 'The predecessor must target the same Deifinu product, channel and Windows x64 runtime.'
            }
            try { $prior = [System.Management.Automation.SemanticVersion]::new($fields['version']) }
            catch { throw 'The predecessor has an invalid package version.' }
            $priorChannel = if ($prior.PreReleaseLabel) { 'beta' } else { 'stable' }
            if ($priorChannel -cne $Channel -or $prior.BuildLabel -or
                $prior -ge [System.Management.Automation.SemanticVersion]::new($Version) -or
                $fields['version'] -cne $prior.ToString() -or
                [IO.Path]::GetFileName($Package) -cne "DeifinuDesktop-$prior-$Channel-full.nupkg") {
                throw 'The predecessor must be an older full package with the canonical filename.'
            }
        }
        if ($null -eq $archive.GetEntry('lib/app/Deifinu.exe') -or $null -eq $archive.GetEntry('lib/app/Deifinu.dll')) {
            throw 'The predecessor is missing a full package executable or managed entry point.'
        }
    } finally { $archive.Dispose() }
}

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

function Get-PackagePayloadDigests([string]$Path) {
    $files = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        foreach ($entry in $archive.Entries) {
            if (-not $entry.FullName.StartsWith('lib/app/', [StringComparison]::Ordinal) -or $entry.Name.Length -eq 0) { continue }
            $stream = $entry.Open()
            try { $files.Add($entry.FullName, [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))) }
            finally { $stream.Dispose() }
        }
    } finally { $archive.Dispose() }
    return ,$files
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
    $actual = Get-PackagePayloadDigests $reconstructed
    $expected = Get-PackagePayloadDigests $artifacts.Full
    if ($actual.Count -ne $expected.Count) { throw 'The delta reconstructed a different number of payload files.' }
    foreach ($path in $expected.Keys) {
        if (-not $actual.ContainsKey($path) -or $actual[$path] -cne $expected[$path]) {
            throw "The delta did not reconstruct the verified payload file '$path'."
        }
    }
    Write-Host "Verified the delta reconstructs all $($expected.Count) full-package payload files."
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
