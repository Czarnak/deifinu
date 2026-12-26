# Assemble the exact draft assets from a verified S7e packaging run.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]$Context,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{40}\z', Options = 'None')][string]$CommitSha,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'package-payload-digest.ps1')
. (Join-Path $PSScriptRoot 'release-channel.ps1')

function Get-ReleaseInput([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item -isnot [IO.FileInfo] -or $item.Length -le 0 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected an ordinary, nonempty release file at '$Path'."
    }
    return $item
}

function Read-ReleaseJson([string]$Path) {
    $file = Get-ReleaseInput $Path
    return Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json -AsHashtable
}

function Get-ReleaseHash([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function New-AssetRecord([string]$Type, [string]$Path) {
    $file = Get-ReleaseInput $Path
    return [ordered]@{ type = $Type; name = $file.Name; size = $file.Length; sha256 = Get-ReleaseHash $file.FullName }
}

function Write-ReleaseJson([string]$Path, $Value) {
    $json = ConvertTo-Json -InputObject $Value -Depth 10
    [IO.File]::WriteAllText($Path, $json.Replace("`r`n", "`n") + "`n")
}

$product = 'DeifinuDesktop'
$runtimeIdentifier = 'win-x64'
$version = $Context.Version
$channel = Get-ReleaseChannel $version
if ($Context.Channel -cne $channel) { throw 'The verified version and release channel do not agree.' }
if ($channel -ceq 'stable' -and ($Context.Artifacts.Delta -or $Context.Artifacts.OlderFull)) {
    throw 'Stable releases require a full package without a delta or predecessor.'
}

$build = Read-ReleaseJson $Context.BuildManifest
if ($build -isnot [Collections.IDictionary] -or $build['schemaVersion'] -ne 1 -or $build['packageId'] -cne $product -or
    $build['version'] -cne $version -or $build['channel'] -cne $channel -or $build['runtimeIdentifier'] -cne $runtimeIdentifier -or
    $build['files'] -isnot [array]) {
    throw 'The verified build manifest does not describe this release candidate.'
}

$artifactNames = [ordered]@{
    Setup = "$product-$channel-Setup.exe"
    Portable = "$product-$channel-Portable.zip"
    Full = "$product-$version-$channel-full.nupkg"
}
if ($Context.Artifacts.Delta) { $artifactNames.Add('Delta', "$product-$version-$channel-delta.nupkg") }
$buildRecords = @{}
$sources = @{}
foreach ($record in $build.files) {
    if ($record -isnot [Collections.IDictionary] -or $record['type'] -cnotin $artifactNames.Keys -or
        $record['name'] -cne $artifactNames[$record.type] -or $record['size'] -isnot [long] -or $record.size -le 0 -or
        $record['sha256'] -cnotmatch '\A[0-9a-f]{64}\z' -or $buildRecords.ContainsKey($record.type)) {
        throw 'Unexpected record in the verified build manifest.'
    }
    $file = Get-ReleaseInput $Context.Artifacts.($record.type)
    if ($file.Name -cne $record.name -or $file.Length -ne $record.size) {
        throw "The build output does not match '$($record.name)'."
    }
    $buildRecords.Add($record.type, $record)
    $sources.Add($record.type, $file.FullName)
}
if ($buildRecords.Count -ne $artifactNames.Count) { throw 'The verified build manifest is missing a current artifact.' }

$inventory = Read-ReleaseJson $Context.DistributionInventory
$desktop = Get-ReleaseInput (Join-Path $Context.Artifacts.FullPayload 'Deifinu.exe')
$desktopInventory = @($inventory.files | Where-Object path -CEQ 'Deifinu.exe')
if ($inventory.version -cne $version -or $desktopInventory.Count -ne 1 -or $desktop.Length -ne $desktopInventory[0].size -or
    (Get-ReleaseHash $desktop.FullName) -cne $desktopInventory[0].sha256 -or $desktop.VersionInfo.ProductVersion -cne "$version+$CommitSha") {
    throw 'The verified desktop executable does not identify this release version and dispatched SHA.'
}

$notes = Get-ReleaseInput $Context.ReleaseNotes
$notesText = [IO.File]::ReadAllText($notes.FullName).Trim()
if (-not $notesText) { throw 'Release notes are empty.' }
$feedSource = Get-ReleaseInput $Context.Artifacts.ReleaseIndex
$feedBytes = [IO.File]::ReadAllBytes($feedSource.FullName)
$feedHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($feedBytes)).ToLowerInvariant()
$update = Read-ReleaseJson $Context.UpdateManifest
if ($update -isnot [Collections.IDictionary] -or $update['schemaVersion'] -ne 1 -or $update['packageId'] -cne $product -or
    $update['channel'] -cne $channel -or $update['runtimeIdentifier'] -cne $runtimeIdentifier -or $update['indexSha256'] -cne $feedHash) {
    throw 'The local update manifest does not match the exact verified cumulative index.'
}
$feed = [Text.Encoding]::UTF8.GetString($feedBytes) | ConvertFrom-Json -AsHashtable
if ($feed -isnot [Collections.IDictionary] -or $feed['Assets'] -isnot [array]) { throw 'Invalid cumulative release index.' }

$priorFile = $null
if ($Context.Artifacts.OlderFull) { $priorFile = Get-ReleaseInput $Context.Artifacts.OlderFull }
if ([bool]$priorFile -ne $artifactNames.Contains('Delta')) { throw 'The verified delta must have exactly one predecessor.' }
$expectedRecords = if ($priorFile) { 3 } else { 1 }
if ($feed.Assets.Count -ne $expectedRecords) { throw 'Unexpected number of records in the verified cumulative index.' }
$included = [ordered]@{}
$olderEntry = $null
foreach ($entry in $feed.Assets) {
    if ($entry -isnot [Collections.IDictionary] -or $entry['PackageId'] -cne $product -or
        $entry['Version'] -isnot [string] -or (Get-ReleaseChannel $entry.Version) -cne $channel -or
        $entry['Type'] -cnotin 'Full', 'Delta' -or $entry['Size'] -isnot [long] -or
        ($entry.Type -ceq 'Full' -and $entry.Contains('DeifinuDelta')) -or
        $entry['SHA256'] -notmatch '\A[0-9a-f]{64}\z' -or $entry['SHA1'] -notmatch '\A[0-9a-f]{40}\z') {
        throw 'Invalid package record in the verified cumulative index.'
    }
    if ($entry.Version -ceq $version) {
        if (-not $buildRecords.ContainsKey($entry.Type) -or $included.Contains($entry.Type) -or
            $entry.FileName -cne $artifactNames[$entry.Type] -or $entry.Size -ne $buildRecords[$entry.Type].size -or
            $entry.SHA256 -ine $buildRecords[$entry.Type].sha256 -or $entry['NotesMarkdown'] -isnot [string] -or
            $entry.NotesMarkdown.Trim() -cne $notesText) {
            throw 'The current release index record does not match the verified build and release notes.'
        }
        $included.Add($entry.Type, $entry)
    } elseif ($olderEntry -or -not $priorFile -or $entry.Type -cne 'Full' -or
        $entry.FileName -cne "$product-$($entry.Version)-$channel-full.nupkg" -or $entry.FileName -cne $priorFile.Name -or
        $entry.Size -ne $priorFile.Length -or $entry.SHA256 -ine (Get-ReleaseHash $priorFile.FullName) -or
        [System.Management.Automation.SemanticVersion]::new($entry.Version) -ge [System.Management.Automation.SemanticVersion]::new($version)) {
        throw 'The cumulative index contains an unexpected predecessor record.'
    } else { $olderEntry = $entry }
}
if (-not $included.Contains('Full') -or $included.Contains('Delta') -ne $artifactNames.Contains('Delta') -or
    [bool]$priorFile -ne [bool]$olderEntry) {
    throw 'The verified cumulative index is missing an expected package.'
}
if ($included.Contains('Delta') -and $included['Delta'].Contains('DeifinuDelta')) {
    $metadata = $included['Delta']['DeifinuDelta']
    if ($metadata -isnot [Collections.IDictionary] -or $metadata['BaseVersion'] -cne $olderEntry.Version -or
        $metadata['BaseSize'] -isnot [long] -or $metadata['BaseSize'] -ne $olderEntry.Size -or
        $metadata['BaseSha256'] -ine $olderEntry.SHA256 -or
        $metadata['BasePayloadSha256'] -ine (Get-CanonicalPackagePayloadDigest $priorFile.FullName).Sha256 -or
        $metadata['TargetPayloadSha256'] -ine (Get-CanonicalPackagePayloadDigest $sources['Full']).Sha256) {
        throw 'The delta metadata does not match the verified predecessor and target.'
    }
}

$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'The release asset output directory already exists.' }
$assets = [IO.Directory]::CreateDirectory((Join-Path $output 'assets')).FullName
$evidence = [IO.Directory]::CreateDirectory((Join-Path $output 'evidence')).FullName
$records = [Collections.Generic.List[object]]::new()
foreach ($kind in $artifactNames.Keys) {
    $destination = Join-Path $assets $artifactNames[$kind]
    [IO.File]::Copy($sources[$kind], $destination)
    $record = New-AssetRecord $kind $destination
    if ($record.sha256 -cne $buildRecords[$kind].sha256 -or $record.size -ne $buildRecords[$kind].size -or
        ($included.Contains($kind) -and (Get-FileHash -LiteralPath $destination -Algorithm SHA1).Hash -ine $included[$kind].SHA1)) {
        throw "The assembled asset '$($record.name)' does not match the verified build."
    }
    $records.Add($record)
}

$releaseIndex = Join-Path $assets "releases.$channel.json"
$releaseEntries = foreach ($kind in 'Full', 'Delta') { if ($included.Contains($kind)) { $included[$kind] } }
Write-ReleaseJson $releaseIndex ([ordered]@{ Assets = @($releaseEntries) })
$records.Add((New-AssetRecord 'ReleaseIndex' $releaseIndex))
$updateManifest = Join-Path $assets "deifinu-updates.$channel.json"
Write-ReleaseJson $updateManifest ([ordered]@{
    schemaVersion = 1; packageId = $product; channel = $channel; runtimeIdentifier = $runtimeIdentifier
    indexSha256 = Get-ReleaseHash $releaseIndex
})
$records.Add((New-AssetRecord 'UpdateManifest' $updateManifest))
$checksums = Join-Path $assets 'SHA256SUMS.txt'
$checksumLines = foreach ($record in $records) { "$($record.sha256)  $($record.name)" }
[IO.File]::WriteAllText($checksums, ($checksumLines -join "`n") + "`n")
$records.Add((New-AssetRecord 'Checksums' $checksums))

$sourceEvidence = [ordered]@{
    'current-build.json' = $Context.BuildManifest
    'distribution-inventory.json' = $Context.DistributionInventory
    'viewer-inventory.json' = $Context.ViewerInventory
    'full-supplemental.json' = Join-Path (Split-Path -Parent $Context.Artifacts.PortableSupplementalInventory) 'full-supplemental.json'
    'portable-supplemental.json' = $Context.Artifacts.PortableSupplementalInventory
}
[IO.File]::Copy($notes.FullName, (Join-Path $evidence 'release-notes.md'))
$reports = foreach ($name in $sourceEvidence.Keys) {
    $source = Get-ReleaseInput $sourceEvidence[$name]
    $destination = Join-Path $evidence $name
    [IO.File]::Copy($source.FullName, $destination)
    [ordered]@{ path = $name; size = $source.Length; sha256 = Get-ReleaseHash $destination }
}
$manifest = Join-Path $evidence 'release-manifest.json'
Write-ReleaseJson $manifest ([ordered]@{
    schemaVersion = 2; packageId = $product; version = $version; tag = "v$version"; channel = $channel
    runtimeIdentifier = $runtimeIdentifier; commitSha = $CommitSha
    notesSha256 = Get-ReleaseHash (Join-Path $evidence 'release-notes.md')
    reports = @($reports); files = $records.ToArray()
})

[pscustomobject][ordered]@{
    AssetDirectory = $assets; EvidenceDirectory = $evidence; Manifest = $manifest
    Checksums = $checksums; ReleaseIndex = $releaseIndex; UpdateManifest = $updateManifest
}
