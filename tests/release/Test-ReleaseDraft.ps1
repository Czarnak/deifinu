# Exercise the release producer and upload checks offline, without packaging or credentials.
#requires -Version 7.0
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$scripts = Join-Path $PSScriptRoot '../../scripts'
$assemble = Join-Path $scripts 'new-release-assets.ps1'
$publish = Join-Path $scripts 'publish-release-draft.ps1'
. (Join-Path $scripts 'release-channel.ps1')
. (Join-Path $scripts 'package-payload-digest.ps1')
$sha = '1' * 40
$reportNames = @(
    'current-build.json', 'distribution-inventory.json', 'viewer-inventory.json',
    'full-supplemental.json', 'portable-supplemental.json'
)

function Invoke-WebRequest { throw 'Offline verification attempted a network request.' }

function Assert-Rejected([scriptblock]$Action, [string]$Expected) {
    try { & $Action | Out-Null }
    catch {
        if ($_.Exception.Message -notlike "*$Expected*") { throw }
        return
    }
    throw "Expected a rejection containing '$Expected'."
}

function Write-FixtureJson([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 10))
}

function Get-FixtureDigest([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function New-SyntheticBuild([string]$Root, [string]$Version, [string]$Channel, [bool]$Delta) {
    # Use the Windows .NET Framework compiler to stamp a real PE. Never execute it.
    $source = Join-Path $Root 'fixture.cs'
    $desktop = Join-Path $Root 'Deifinu.exe'
    [IO.File]::WriteAllText($source, @"
[assembly: System.Reflection.AssemblyInformationalVersion("$Version+$sha")]
class Fixture { static void Main() {} }
"@)
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    & $compiler /nologo /target:exe "/out:$desktop" $source | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile the synthetic desktop executable.' }

    $artifacts = @{
        FullPayload = $Root; Delta = $null; OlderFull = $null
        PortableSupplementalInventory = Join-Path $Root 'portable-supplemental.json'
        ReleaseIndex = Join-Path $Root "releases.$Channel.json"
    }
    $context = @{
        Version = $Version; Channel = $Channel; Artifacts = $artifacts
        BuildManifest = Join-Path $Root 'current-build.json'
        DistributionInventory = Join-Path $Root 'distribution-inventory.json'
        ViewerInventory = Join-Path $Root 'viewer-inventory.json'
        ReleaseNotes = Join-Path $Root 'release-notes.md'
        UpdateManifest = Join-Path $Root "deifinu-updates.$Channel.json"
    }
    $notes = 'Test notes'
    [IO.File]::WriteAllText($context.ReleaseNotes, $notes)
    $desktopRecord = @{
        path = 'Deifinu.exe'; size = (Get-Item -LiteralPath $desktop).Length; sha256 = Get-FixtureDigest $desktop
    }
    Write-FixtureJson $context.DistributionInventory @{ version = $Version; files = @($desktopRecord) }
    foreach ($name in 'viewer-inventory.json', 'full-supplemental.json', 'portable-supplemental.json') {
        Write-FixtureJson (Join-Path $Root $name) @{ fixture = $name }
    }

    $artifacts.Setup = Join-Path $Root "DeifinuDesktop-$Channel-Setup.exe"
    $artifacts.Portable = Join-Path $Root "DeifinuDesktop-$Channel-Portable.zip"
    [IO.File]::WriteAllText($artifacts.Setup, 'setup')
    [IO.File]::WriteAllText($artifacts.Portable, 'portable')

    function New-PackageEntry([string]$Kind, [string]$PackageVersion, [string]$Type) {
        $name = "DeifinuDesktop-$PackageVersion-$Channel-$($Type.ToLowerInvariant()).nupkg"
        $path = Join-Path $Root $name
        $artifacts[$Kind] = $path
        $archive = [IO.Compression.ZipFile]::Open($path, 'Create')
        try {
            $writer = [IO.StreamWriter]::new($archive.CreateEntry('fixture.txt').Open())
            try { $writer.Write("$PackageVersion $Type") } finally { $writer.Dispose() }
        } finally { $archive.Dispose() }
        return @{
            Type = $Type; FileName = $name; PackageId = 'DeifinuDesktop'; Version = $PackageVersion
            Size = (Get-Item -LiteralPath $path).Length; SHA256 = Get-FixtureDigest $path; NotesMarkdown = $notes
            SHA1 = (Get-FileHash -LiteralPath $path -Algorithm SHA1).Hash
        }
    }

    $entries = @(New-PackageEntry Full $Version Full)
    if ($Delta) {
        $prior = New-PackageEntry OlderFull '0.1.0-rc.7' Full
        $patch = New-PackageEntry Delta $Version Delta
        $patch.DeifinuDelta = @{
            BaseVersion = $prior.Version; BaseSize = $prior.Size; BaseSha256 = $prior.SHA256
            BasePayloadSha256 = (Get-CanonicalPackagePayloadDigest $artifacts.OlderFull).Sha256
            TargetPayloadSha256 = (Get-CanonicalPackagePayloadDigest $artifacts.Full).Sha256
        }
        $entries += $prior, $patch
    }
    $files = foreach ($kind in 'Setup', 'Portable', 'Full', 'Delta') {
        if (-not $artifacts[$kind]) { continue }
        $file = Get-Item -LiteralPath $artifacts[$kind]
        @{ type = $kind; name = $file.Name; size = $file.Length; sha256 = Get-FixtureDigest $file.FullName }
    }
    $identity = @{ schemaVersion = 1; packageId = 'DeifinuDesktop'; channel = $Channel; runtimeIdentifier = 'win-x64' }
    Write-FixtureJson $context.BuildManifest ($identity + @{ version = $Version; files = @($files) })
    Write-FixtureJson $artifacts.ReleaseIndex @{ Assets = $entries }
    Write-FixtureJson $context.UpdateManifest ($identity + @{ indexSha256 = Get-FixtureDigest $artifacts.ReleaseIndex })
    return $context
}

# Regenerate for every mutation. No previous failure can mask the one under test.
function Assert-CandidateRejected($Context, [scriptblock]$Change, [string]$Expected) {
    $directory = Join-Path $Context.Artifacts.FullPayload ([Guid]::NewGuid().ToString('N'))
    $set = & $assemble -Context $Context -CommitSha $sha -OutputDirectory $directory
    $data = Get-Content -LiteralPath $set.Manifest -Raw | ConvertFrom-Json -AsHashtable
    & $Change $set $data
    Assert-Rejected {
        & $publish -Version $Context.Version -CommitSha $sha -AssetDirectory $set.AssetDirectory `
            -EvidenceDirectory $set.EvidenceDirectory -VerifyOnly
    } $Expected
}

function Test-ReportFailures($Context) {
    Assert-CandidateRejected $Context {
        param($set)
        # A soft hyphen can disappear in linguistic comparisons of file names.
        $copy = Join-Path $set.EvidenceDirectory "current-`u{00AD}build.json"
        [IO.File]::Copy((Join-Path $set.EvidenceDirectory 'current-build.json'), $copy)
    } 'unexpected evidence entry'
    for ($i = 0; $i -lt $reportNames.Count; $i++) {
        $name = $reportNames[$i]
        $other = $reportNames[($i + 1) % $reportNames.Count]
        Assert-CandidateRejected $Context {
            param($set)
            [IO.File]::Delete((Join-Path $set.EvidenceDirectory $name))
        } "Missing or invalid release report '$name'. Regenerate"
        Assert-CandidateRejected $Context {
            param($set)
            $path = Join-Path $set.EvidenceDirectory $name
            # Keep the byte count and JSON content equivalent. Only the digest can catch this.
            [IO.File]::WriteAllText($path, [IO.File]::ReadAllText($path).Replace("`n", ' '))
        } "Release report '$name' differs"
        Assert-CandidateRejected $Context {
            param($set)
            $first = Join-Path $set.EvidenceDirectory $name
            $second = Join-Path $set.EvidenceDirectory $other
            $bytes = [IO.File]::ReadAllBytes($first)
            [IO.File]::Copy($second, $first, $true)
            [IO.File]::WriteAllBytes($second, $bytes)
        } 'differs from the verified artifact'
        Assert-CandidateRejected $Context {
            param($set, $data)
            $duplicate = $data.reports | Where-Object path -CEQ $name
            $data.reports = @($data.reports | Where-Object path -CNE $other) + $duplicate
            Write-FixtureJson $set.Manifest $data
        } 'duplicate or invalid release report binding'
        Assert-CandidateRejected $Context {
            param($set)
            [IO.File]::Copy((Join-Path $set.EvidenceDirectory $name), (Join-Path $set.EvidenceDirectory "copy-$name"))
        } 'unexpected evidence entry'
        Assert-CandidateRejected $Context {
            param($set, $data)
            $data.reports = @($data.reports | Where-Object path -CNE $name)
            Write-FixtureJson $set.Manifest $data
        } 'Incomplete release report bindings. Regenerate'
        Assert-CandidateRejected $Context {
            param($set, $data)
            $record = $data.reports | Where-Object path -CEQ $name
            $record.size++
            Write-FixtureJson $set.Manifest $data
        } "Release report '$name' differs"
    }
    Assert-CandidateRejected $Context {
        param($set, $data)
        $data.Remove('reports')
        Write-FixtureJson $set.Manifest $data
    } 'Missing release report bindings. Regenerate'
    Assert-CandidateRejected $Context {
        param($set, $data)
        $data.schemaVersion = 1
        $data.Remove('reports')
        Write-FixtureJson $set.Manifest $data
    } 'release manifest. Regenerate'
    Assert-CandidateRejected $Context {
        param($set, $data)
        $data.reports[0].path = '../current-build.json'
        Write-FixtureJson $set.Manifest $data
    } 'invalid release report binding'
    Assert-CandidateRejected $Context {
        param($set, $data)
        $data.reports[0].Remove('sha256')
        Write-FixtureJson $set.Manifest $data
    } 'invalid release report binding'
    Assert-CandidateRejected $Context {
        param($set)
        [IO.File]::Delete($set.Manifest)
    } 'Missing or invalid release manifest. Regenerate'
}

# Update outer file hashes after an intentional edit so the semantic checks must run.
function Update-FixtureAsset($Set, $Record) {
    $file = Get-Item -LiteralPath (Join-Path $Set.AssetDirectory $Record.name)
    $Record.size = $file.Length
    $Record.sha256 = Get-FixtureDigest $file.FullName
}

function Test-AssetFailures($Context) {
    Assert-CandidateRejected $Context {
        param($set)
        [IO.File]::AppendAllText($set.ReleaseIndex, ' ')
    } 'differs from the verified artifact'
    Assert-CandidateRejected $Context {
        param($set)
        [IO.File]::AppendAllText((Join-Path $set.EvidenceDirectory 'release-notes.md'), 'changed')
    } 'evidence does not match'
    Assert-CandidateRejected $Context {
        param($set, $data)
        $data.version = '0.1.1'
        Write-FixtureJson $set.Manifest $data
    } 'evidence does not match'
    Assert-CandidateRejected $Context {
        param($set, $data)
        $data.commitSha = '2' * 40
        Write-FixtureJson $set.Manifest $data
    } 'evidence does not match'
    Assert-CandidateRejected $Context {
        param($set, $data)
        [IO.File]::AppendAllText($set.Checksums, ' ')
        Update-FixtureAsset $set ($data.files | Where-Object type -CEQ 'Checksums')
        Write-FixtureJson $set.Manifest $data
    } 'SHA256SUMS.txt does not match'
    Assert-CandidateRejected $Context {
        param($set, $data)
        $index = Get-Content -LiteralPath $set.ReleaseIndex -Raw | ConvertFrom-Json -AsHashtable
        $index.Assets[0].SHA1 = '0' * 40
        Write-FixtureJson $set.ReleaseIndex $index
        Update-FixtureAsset $set ($data.files | Where-Object type -CEQ 'ReleaseIndex')
        $update = Get-Content -LiteralPath $set.UpdateManifest -Raw | ConvertFrom-Json -AsHashtable
        $update.indexSha256 = Get-FixtureDigest $set.ReleaseIndex
        Write-FixtureJson $set.UpdateManifest $update
        Update-FixtureAsset $set ($data.files | Where-Object type -CEQ 'UpdateManifest')
        $lines = foreach ($record in $data.files) {
            if ($record.type -cne 'Checksums') { "$($record.sha256)  $($record.name)" }
        }
        [IO.File]::WriteAllText($set.Checksums, ($lines -join "`n") + "`n")
        Update-FixtureAsset $set ($data.files | Where-Object type -CEQ 'Checksums')
        Write-FixtureJson $set.Manifest $data
    } 'Release index metadata does not match'
}

function Test-Draft([string]$Version, [string]$Channel, [bool]$Delta) {
    $root = [IO.Directory]::CreateTempSubdirectory('deifinu-release-')
    try {
        $context = New-SyntheticBuild $root.FullName $Version $Channel $Delta
        $output = Join-Path $root.FullName 'candidate'
        Assert-Rejected { & $assemble -Context $context -CommitSha ('2' * 40) -OutputDirectory $output } 'desktop executable'
        $candidate = & $assemble -Context $context -CommitSha $sha -OutputDirectory $output
        $arguments = @{
            Version = $Version; CommitSha = $sha
            AssetDirectory = $candidate.AssetDirectory; EvidenceDirectory = $candidate.EvidenceDirectory
        }
        $result = & $publish @arguments -VerifyOnly
        $manifest = Get-Content -LiteralPath $candidate.Manifest -Raw | ConvertFrom-Json -AsHashtable
        $expected = @(
            "DeifinuDesktop-$Channel-Setup.exe", "DeifinuDesktop-$Channel-Portable.zip",
            "DeifinuDesktop-$Version-$Channel-full.nupkg", "releases.$Channel.json",
            "deifinu-updates.$Channel.json", 'SHA256SUMS.txt'
        )
        if ($Delta) { $expected += "DeifinuDesktop-$Version-$Channel-delta.nupkg" }
        if ($result.Tag -cne "v$Version" -or $result.Prerelease -ne ($Channel -ceq 'beta') -or
            $result.AssetCount -ne $expected.Count -or
            (Compare-Object $expected $manifest.files.name -CaseSensitive) -or
            (Compare-Object $expected (Get-ChildItem -LiteralPath $candidate.AssetDirectory -Name) -CaseSensitive)) {
            throw 'Unexpected offline verification result or upload list.'
        }
        if (-not $manifest.Contains('reports') -or $manifest.reports.Count -ne $reportNames.Count) {
            throw 'Missing release report bindings.'
        }
        foreach ($name in $reportNames) {
            $records = @($manifest.reports | Where-Object path -CEQ $name)
            $source = Get-Item -LiteralPath (Join-Path $root.FullName $name)
            if ($records.Count -ne 1 -or $records[0].size -ne $source.Length -or
                $records[0].sha256 -cne (Get-FixtureDigest $source.FullName) -or
                $records[0].sha256 -cne (Get-FixtureDigest (Join-Path $candidate.EvidenceDirectory $name))) {
                throw "Incorrect release report binding for '$name'."
            }
        }
        Assert-Rejected { & $publish @arguments } 'explicit confirmation'
        Assert-Rejected { & $publish @arguments -VerifyOnly -ConfirmDraftUpload } 'cannot be combined'
        Assert-CandidateRejected $context {
            param($set, $data)
            $data.channel = if ($Channel -ceq 'beta') { 'stable' } else { 'beta' }
            Write-FixtureJson $set.Manifest $data
        } 'evidence does not match'
        if ($Channel -ceq 'stable') {
            Assert-CandidateRejected $context {
                param($set, $data)
                $data.files += @{
                    type = 'Delta'; name = "DeifinuDesktop-$Version-stable-delta.nupkg"; size = 1; sha256 = 'a' * 64
                }
                Write-FixtureJson $set.Manifest $data
            } 'invalid manifest asset'
            Test-ReportFailures $context
            Test-AssetFailures $context
        }
    } finally {
        $root.Delete($true)
    }
}

Test-Draft '0.1.0' 'stable' $false
Test-Draft '0.1.0-rc.8' 'beta' $true
Test-Draft '0.1.0-rc.7' 'beta' $false
$context = @{ Version = '0.1.0'; Channel = 'stable'; Artifacts = @{ Delta = $null; OlderFull = 'previous' } }
Assert-Rejected {
    & $assemble -Context $context -CommitSha $sha -OutputDirectory $PSScriptRoot
} 'without a delta or predecessor'
foreach ($invalid in '0.1.0-beta', '0.1.0-RC.1', '0.1.0-rc.01', '00.1.0', '0.1.0+build') {
    Assert-Rejected { Get-ReleaseChannel $invalid } 'canonical'
}
Write-Host 'Verified stable and beta release draft safeguards.'
