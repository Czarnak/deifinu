[CmdletBinding()]
param(
    [ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+\z')][string]$Repo,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{40}\z', Options = 'CultureInvariant')][string]$CommitSha,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$AssetDirectory,
    [Parameter(Mandatory)][string]$EvidenceDirectory,
    [switch]$ConfirmDraftUpload,
    [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'release-channel.ps1')
if ($VerifyOnly -and $ConfirmDraftUpload) { throw 'Verification and draft upload cannot be combined.' }
if (-not $VerifyOnly -and -not $ConfirmDraftUpload) { throw 'Draft upload requires explicit confirmation.' }

$tag = "v$Version"
$product = 'DeifinuDesktop'
$channel = Get-ReleaseChannel $Version
$prerelease = $channel -ceq 'beta'
$runtimeIdentifier = 'win-x64'
$title = "Deifinu $Version"
$feedName = "releases.$channel.json"
$updateName = "deifinu-updates.$channel.json"
$checksumsName = 'SHA256SUMS.txt'
$utf8 = [Text.UTF8Encoding]::new($false, $true)

function Get-DraftFile([string]$Path, [string]$Label) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Missing or invalid $Label."
    }
    return $item
}

function Get-DraftDigest([string]$Path, [string]$Algorithm = 'SHA256') {
    return (Get-FileHash -LiteralPath $Path -Algorithm $Algorithm).Hash.ToLowerInvariant()
}

function Confirm-UniqueDraftJsonProperties([Text.Json.JsonElement]$Element, [string]$Label) {
    if ($Element.ValueKind -eq [Text.Json.JsonValueKind]::Object) {
        $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($property in $Element.EnumerateObject()) {
            if (-not $names.Add($property.Name)) { throw "Duplicate JSON properties in $Label." }
            Confirm-UniqueDraftJsonProperties $property.Value $Label
        }
    } elseif ($Element.ValueKind -eq [Text.Json.JsonValueKind]::Array) {
        foreach ($item in $Element.EnumerateArray()) { Confirm-UniqueDraftJsonProperties $item $Label }
    }
}

function Read-DraftJson([string]$Text, [string]$Label) {
    try { $document = [Text.Json.JsonDocument]::Parse($Text) }
    catch { throw "Invalid JSON for $Label." }
    try { Confirm-UniqueDraftJsonProperties $document.RootElement $Label }
    finally { $document.Dispose() }
    try { $parsed = ConvertFrom-Json -InputObject $Text -AsHashtable -NoEnumerate }
    catch { throw "Invalid JSON for $Label." }
    return ,$parsed
}

function Test-DraftStrings($Record, [string[]]$Names) {
    foreach ($name in $Names) {
        if ($Record[$name] -isnot [string]) { return $false }
    }
    return $true
}

function Assert-DraftReports([IO.DirectoryInfo]$Directory, $Reports) {
    $paths = [string[]]@(
        'current-build.json', 'distribution-inventory.json', 'viewer-inventory.json',
        'full-supplemental.json', 'portable-supplemental.json'
    )
    $remaining = [Collections.Generic.HashSet[string]]::new($paths, [StringComparer]::Ordinal)
    if ($Reports -isnot [array]) { throw 'Missing release report bindings.' }
    foreach ($record in $Reports) {
        if ($record -isnot [Collections.IDictionary] -or -not (Test-DraftStrings $record @('path', 'sha256')) -or
            -not $remaining.Remove($record.path) -or $record['size'] -isnot [long] -or $record.size -le 0 -or
            $record.sha256 -cnotmatch '\A[0-9a-f]{64}\z') {
            throw 'Unexpected, duplicate or invalid release report binding.'
        }
        $file = Get-DraftFile (Join-Path $Directory.FullName $record.path) "release report '$($record.path)'"
        if ($file.Name -cne $record.path -or $file.Length -ne $record.size -or
            (Get-DraftDigest $file.FullName) -cne $record.sha256) {
            throw "Release report '$($record.path)' differs from the verified artifact."
        }
    }
    if ($remaining.Count) { throw 'Incomplete release report bindings.' }
    $allowed = [Collections.Generic.HashSet[string]]::new($paths, [StringComparer]::Ordinal)
    $allowed.UnionWith([string[]]@('release-manifest.json', 'release-notes.md'))
    foreach ($entry in $Directory.EnumerateFileSystemInfos()) {
        if (-not $allowed.Contains($entry.Name)) { throw 'Unexpected evidence entry.' }
    }
}

function Assert-ReleaseIndex([string]$Path, $Packages) {
    $document = Read-DraftJson ([IO.File]::ReadAllText($Path, $utf8)) 'release index'
    if ($document -isnot [Collections.IDictionary] -or $document['Assets'] -isnot [array] -or
        $document.Assets.Count -ne $Packages.Count) { throw 'The release index must reference only the current packages.' }
    $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($entry in $document.Assets) {
        if ($entry -isnot [Collections.IDictionary] -or
            -not (Test-DraftStrings $entry @('FileName', 'PackageId', 'Version', 'Type', 'SHA1', 'SHA256')) -or
            $entry['NotesMarkdown'] -isnot [string] -or $entry.NotesMarkdown.Trim() -cne $notes.Trim() -or
            ($entry['Type'] -ceq 'Full' -and $entry.Contains('DeifinuDelta')) -or
            ($null -ne $entry['NotesHTML'] -and $entry['NotesHTML'] -isnot [string]) -or
            -not $Packages.ContainsKey($entry.FileName) -or -not $names.Add($entry.FileName)) {
            throw 'The release index contains an unexpected or duplicate package.'
        }
        $package = $Packages[$entry.FileName]
        if ($entry['PackageId'] -cne $product -or $entry['Version'] -cne $Version -or
            $entry['Type'] -cne $package.Type -or $entry['Size'] -isnot [long] -or $entry.Size -ne $package.Size -or
            $entry['SHA1'] -ine $package.Sha1 -or $entry['SHA256'] -ine $package.Sha256) {
            throw "Release index metadata does not match '$($entry.FileName)'."
        }
    }
}

function Invoke-DraftRequest {
    param(
        [string]$Uri,
        [string]$Stage,
        [ValidateSet('Get', 'Post')][string]$Method = 'Get',
        [int[]]$ExpectedStatus = @(200),
        [string]$JsonBody,
        [string]$UploadFile,
        [string]$DownloadFile
    )
    $request = @{
        Uri = $Uri
        Method = $Method
        Authentication = 'Bearer'
        Token = $token
        Headers = @{ Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }
        MaximumRedirection = 0
        SkipHttpErrorCheck = $true
        TimeoutSec = 300
    }
    if ($JsonBody) {
        $request.Body = $JsonBody
        $request.ContentType = 'application/json; charset=utf-8'
    }
    if ($UploadFile) {
        $request.InFile = $UploadFile
        $request.ContentType = 'application/octet-stream'
    }
    if ($DownloadFile) {
        # GitHub can serve the bytes directly or redirect to a signed HTTPS URL.
        # PowerShell drops the Authorization header on redirects by default.
        $request.Headers.Accept = 'application/octet-stream'
        $request.MaximumRedirection = 5
        $request.OutFile = $DownloadFile
        $request.PassThru = $true
    }
    try { $response = Invoke-WebRequest @request }
    catch { throw "GitHub request failed while $Stage." }
    if ([int]$response.StatusCode -notin $ExpectedStatus) {
        throw "GitHub returned HTTP $([int]$response.StatusCode) while $Stage."
    }
    return $response
}

function Get-DraftPages([string]$Uri, [string]$Stage) {
    for ($page = 1; $page -le 1000; $page++) {
        $response = Invoke-DraftRequest -Uri "${Uri}?per_page=100&page=$page" -Stage $Stage
        $items = Read-DraftJson $response.Content $Stage
        if ($items -isnot [array] -or $items.Count -gt 100) { throw "Invalid GitHub list while $Stage." }
        foreach ($item in $items) {
            if ($item -isnot [Collections.IDictionary]) { throw "Invalid GitHub record while $Stage." }
            $item
        }
        if ($items.Count -lt 100) { return }
    }
    throw "GitHub pagination limit reached while $Stage."
}

function Assert-PendingTagAbsent {
    $response = Invoke-DraftRequest -Uri "$baseUri/git/ref/tags/$tag" -Stage "checking tag $tag" -ExpectedStatus @(200, 404)
    if ([int]$response.StatusCode -ne 404) { throw "Tag '$tag' already exists. The release tag must be pending." }
}

function Assert-ExactDraft($Draft, [long]$ReleaseId) {
    if ($Draft -isnot [Collections.IDictionary] -or $Draft['id'] -isnot [long] -or $Draft.id -ne $ReleaseId -or
        -not (Test-DraftStrings $Draft @('tag_name', 'target_commitish', 'name', 'body')) -or
        $Draft['tag_name'] -cne $tag -or $Draft['target_commitish'] -cne $CommitSha -or
        $Draft['draft'] -isnot [bool] -or -not $Draft.draft -or
        $Draft['prerelease'] -isnot [bool] -or $Draft.prerelease -ne $prerelease -or
        $Draft['name'] -cne $title -or $Draft['body'] -cne $notes) {
        throw "Release $ReleaseId does not match the exact $channel draft."
    }
}

function Assert-RemoteAssetDigest($Expected, [long]$AssetId, [switch]$VerifyIndex) {
    $temporary = [IO.Path]::GetTempFileName()
    try {
        $null = Invoke-DraftRequest -Uri "$baseUri/releases/assets/$AssetId" -Stage "downloading release asset $AssetId" -DownloadFile $temporary
        if ((Get-DraftFile $temporary 'downloaded asset').Length -ne $Expected.Size -or
            (Get-DraftDigest $temporary) -cne $Expected.Sha256) {
            throw "Downloaded release asset '$($Expected.Name)' differs from the verified artifact."
        }
        if ($VerifyIndex) { Assert-ReleaseIndex $temporary $packages }
    } finally { [IO.File]::Delete($temporary) }
}

function Assert-RemoteAsset($Asset, $Expected, [switch]$VerifyIndex, [switch]$Download) {
    if ($Asset -isnot [Collections.IDictionary] -or $Asset['id'] -isnot [long] -or $Asset.id -le 0 -or
        -not (Test-DraftStrings $Asset @('name', 'state')) -or
        $Asset['name'] -cne $Expected.Name -or $Asset['state'] -cne 'uploaded' -or
        $Asset['size'] -isnot [long] -or $Asset.size -ne $Expected.Size) {
        throw "Remote release asset '$($Expected.Name)' is incomplete or conflicts with the verified artifact."
    }
    if ($null -ne $Asset['digest'] -and ($Asset.digest -isnot [string] -or
        ($Asset.digest -cne '' -and $Asset.digest -ine "sha256:$($Expected.Sha256)"))) {
        throw "Remote release asset '$($Expected.Name)' has a conflicting digest."
    }
    if ($Download -or $VerifyIndex -or -not $Asset['digest']) { Assert-RemoteAssetDigest $Expected $Asset.id -VerifyIndex:$VerifyIndex }
}

function Get-VerifiedRemoteAssets([long]$ReleaseId, [switch]$FinalCheck) {
    $found = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($asset in @(Get-DraftPages "$baseUri/releases/$ReleaseId/assets" "listing assets on release $ReleaseId")) {
        if ($asset['name'] -isnot [string] -or -not $assets.ContainsKey($asset.name) -or -not $found.Add($asset.name)) {
            throw "Release $ReleaseId contains an unexpected or duplicate asset."
        }
        Assert-RemoteAsset $asset $assets[$asset.name] -VerifyIndex:($FinalCheck -and $asset.name -ceq $feedName) -Download:($FinalCheck -and -not $prerelease)
    }
    return ,$found
}

$assetRoot = Get-Item -LiteralPath $AssetDirectory -Force -ErrorAction SilentlyContinue
$evidenceRoot = Get-Item -LiteralPath $EvidenceDirectory -Force -ErrorAction SilentlyContinue
foreach ($directory in $assetRoot, $evidenceRoot) {
    if ($directory -isnot [IO.DirectoryInfo] -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Artifact and evidence directories must be ordinary directories. Regenerate the complete release set.'
    }
}
try {
    $manifestFile = Get-DraftFile (Join-Path $evidenceRoot.FullName 'release-manifest.json') 'release manifest'
    $notesFile = Get-DraftFile (Join-Path $evidenceRoot.FullName 'release-notes.md') 'release notes'
    $manifest = Read-DraftJson ([IO.File]::ReadAllText($manifestFile.FullName, $utf8)) 'release manifest'
    $notes = [IO.File]::ReadAllText($notesFile.FullName, $utf8)
    if ($manifest -isnot [Collections.IDictionary] -or $manifest['schemaVersion'] -isnot [long] -or $manifest.schemaVersion -ne 2) {
        throw 'Invalid or outdated release manifest.'
    }
    Assert-DraftReports $evidenceRoot $manifest['reports']
} catch {
    throw "$($_.Exception.Message) Regenerate the complete release set."
}
if (-not (Test-DraftStrings $manifest @('packageId', 'version', 'tag', 'channel', 'runtimeIdentifier', 'commitSha', 'notesSha256')) -or
    $manifest['packageId'] -cne $product -or $manifest['version'] -cne $Version -or $manifest['tag'] -cne $tag -or
    $manifest['channel'] -cne $channel -or $manifest['runtimeIdentifier'] -cne $runtimeIdentifier -or
    $manifest['commitSha'] -cne $CommitSha -or $manifest['files'] -isnot [array] -or
    [string]::IsNullOrWhiteSpace($notes) -or $manifest['notesSha256'] -cne (Get-DraftDigest $notesFile.FullName)) {
    throw 'Build evidence does not match the intended draft release or its notes.'
}

$setupName = "$product-$channel-Setup.exe"
$portableName = "$product-$channel-Portable.zip"
$fullName = "$product-$Version-$channel-full.nupkg"
$deltaName = "$product-$Version-$channel-delta.nupkg"
$expected = [ordered]@{
    $setupName = 'Setup'; $portableName = 'Portable'; $fullName = 'Full'; $deltaName = 'Delta'
    $feedName = 'ReleaseIndex'; $updateName = 'UpdateManifest'; $checksumsName = 'Checksums'
}
if (-not $prerelease) { $expected.Remove($deltaName) }
$assets = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
$packages = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
$checksumLines = foreach ($record in $manifest.files) {
    if ($record -isnot [Collections.IDictionary] -or -not (Test-DraftStrings $record @('name', 'type', 'sha256')) -or
        $record.name -cnotin $expected.Keys -or $assets.ContainsKey($record.name) -or
        $record['type'] -cne $expected[$record.name] -or $record['size'] -isnot [long] -or $record.size -le 0 -or
        $record['sha256'] -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Unexpected, duplicate or invalid manifest asset.' }
    $file = Get-DraftFile (Join-Path $assetRoot.FullName $record.name) "manifest asset '$($record.name)'"
    if ($file.Name -cne $record.name -or $file.Length -ne $record.size -or (Get-DraftDigest $file.FullName) -cne $record.sha256) {
        throw "Local asset '$($record.name)' differs from the verified artifact."
    }
    $asset = [pscustomobject]@{ Type = $record.type; Name = $record.name; Size = $record.size; Sha256 = $record.sha256; Path = $file.FullName }
    $assets.Add($record.name, $asset)
    if ($record.type -cin 'Full', 'Delta') {
        $asset | Add-Member -NotePropertyName Sha1 -NotePropertyValue (Get-DraftDigest $file.FullName 'SHA1')
        $packages.Add($asset.Name, $asset)
    }
    if ($record.name -cne $checksumsName) { "$($record.sha256)  $($record.name)" }
}
foreach ($name in $expected.Keys) {
    if ($name -cne $deltaName -and -not $assets.ContainsKey($name)) { throw "Missing required release asset '$name'." }
}
foreach ($item in Get-ChildItem -LiteralPath $assetRoot.FullName -Force) {
    if ($item -isnot [IO.FileInfo] -or -not $assets.ContainsKey($item.Name)) { throw 'The upload directory contains an unexpected entry.' }
}
$expectedChecksums = $utf8.GetBytes(($checksumLines -join "`n") + "`n")
if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($expectedChecksums)) -ine $assets[$checksumsName].Sha256) {
    throw 'SHA256SUMS.txt does not match the intended upload files.'
}
Assert-ReleaseIndex $assets[$feedName].Path $packages
$update = Read-DraftJson ([IO.File]::ReadAllText($assets[$updateName].Path, $utf8)) 'update manifest'
if ($update -isnot [Collections.IDictionary] -or $update['schemaVersion'] -isnot [long] -or $update.schemaVersion -ne 1 -or
    -not (Test-DraftStrings $update @('packageId', 'channel', 'runtimeIdentifier', 'indexSha256')) -or
    $update['packageId'] -cne $product -or $update['channel'] -cne $channel -or $update['runtimeIdentifier'] -cne $runtimeIdentifier -or
    $update['indexSha256'] -cne $assets[$feedName].Sha256) { throw 'The update manifest does not match the intended release index.' }

if ($VerifyOnly) {
    return [pscustomobject]@{ Tag = $tag; Channel = $channel; Prerelease = $prerelease; AssetCount = $assets.Count }
}

if (-not $Repo -or ($Repo -split '/')[1] -in '.', '..') { throw 'Invalid release repository name.' }
if ([string]::IsNullOrWhiteSpace($env:GH_TOKEN)) { throw 'A GitHub token with release permissions is required.' }
$token = ConvertTo-SecureString -String $env:GH_TOKEN -AsPlainText
$baseUri = "https://api.github.com/repos/$Repo"
$uploadUri = "https://uploads.github.com/repos/$Repo/releases"
$repository = Read-DraftJson (Invoke-DraftRequest -Uri $baseUri -Stage 'checking repository').Content 'repository'
if ($repository -isnot [Collections.IDictionary] -or -not (Test-DraftStrings $repository @('full_name', 'visibility')) -or
    $repository['full_name'] -ine $Repo -or
    $repository['private'] -isnot [bool] -or $repository['visibility'] -cnotin 'private', 'public' -or
    $repository.private -ne ($repository.visibility -ceq 'private')) {
    throw 'The target repository identity or visibility does not match.'
}
if ($prerelease -and -not $repository.private) { throw 'Beta drafts require a private repository.' }
Assert-PendingTagAbsent
$matchingReleases = @(foreach ($release in Get-DraftPages "$baseUri/releases" 'checking release conflicts') {
    if ($release['tag_name'] -isnot [string]) { throw 'GitHub returned an invalid release tag.' }
    if ($release.tag_name -ieq $tag) { $release }
})
if ($matchingReleases.Count -gt 1) { throw "Multiple releases match '$tag'. Resolve the conflict before retrying." }
if ($matchingReleases.Count -eq 1) {
    $draft = $matchingReleases[0]
} else {
    Assert-PendingTagAbsent
    $body = [ordered]@{
        tag_name = $tag; target_commitish = $CommitSha; name = $title; body = $notes
        draft = $true; prerelease = $prerelease; generate_release_notes = $false; make_latest = 'false'
    } | ConvertTo-Json -Compress
    $response = Invoke-DraftRequest -Uri "$baseUri/releases" -Stage "creating draft '$tag'" -Method Post -ExpectedStatus 201 -JsonBody $body
    $draft = Read-DraftJson $response.Content 'created release'
}
if ($draft -isnot [Collections.IDictionary] -or $draft['id'] -isnot [long] -or $draft.id -le 0) {
    throw "GitHub did not return a valid release ID for '$tag'. Check the repository before retrying."
}
$releaseId = $draft.id
Write-Host "Release ID $releaseId for $tag."
Assert-ExactDraft $draft $releaseId
$existing = Get-VerifiedRemoteAssets $releaseId
$uploadedCount = 0
foreach ($name in $expected.Keys) {
    if (-not $assets.ContainsKey($name) -or $existing.Contains($name)) { continue }
    Assert-PendingTagAbsent
    $current = Read-DraftJson (Invoke-DraftRequest -Uri "$baseUri/releases/$releaseId" -Stage "rechecking draft $releaseId").Content 'draft release'
    Assert-ExactDraft $current $releaseId
    $asset = $assets[$name]
    $encoded = [Uri]::EscapeDataString($name)
    $response = Invoke-DraftRequest -Uri "$uploadUri/$releaseId/assets?name=$encoded" -Stage "uploading '$name' to release $releaseId" `
        -Method Post -ExpectedStatus 201 -UploadFile $asset.Path
    Assert-RemoteAsset (Read-DraftJson $response.Content 'uploaded release asset') $asset
    $uploadedCount++
}
Assert-PendingTagAbsent
$final = Read-DraftJson (Invoke-DraftRequest -Uri "$baseUri/releases/$releaseId" -Stage "reconciling draft $releaseId").Content 'final draft release'
Assert-ExactDraft $final $releaseId
$verified = Get-VerifiedRemoteAssets $releaseId -FinalCheck
if ($verified.Count -ne $assets.Count) { throw "Release $releaseId is missing one or more verified assets." }
return [pscustomobject][ordered]@{ ReleaseId = $releaseId; Tag = $tag; UploadedCount = $uploadedCount; AlreadyComplete = ($uploadedCount -eq 0) }
