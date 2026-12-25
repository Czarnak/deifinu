# Exercise the exact upload checks with tiny synthetic assets and no credentials.
#requires -Version 7.0
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$scripts = Join-Path $PSScriptRoot '../../scripts'
$publish = Join-Path $scripts 'publish-release-draft.ps1'
. (Join-Path $scripts 'release-channel.ps1')
$sha = '1' * 40

function Invoke-WebRequest { throw 'Offline verification attempted a network request.' }

function Assert-Rejected([scriptblock]$Action, [string]$Expected) {
    try { & $Action | Out-Null }
    catch {
        if ($_.Exception.Message -notlike "*$Expected*") { throw }
        return
    }
    throw "Expected a rejection containing '$Expected'."
}

function Test-Draft([string]$Version, [string]$Channel, [bool]$Delta, [string]$Rejection) {
    $root = Join-Path ([IO.Path]::GetTempPath()) "deifinu-release-$([Guid]::NewGuid().ToString('N'))"
    $assets = [IO.Directory]::CreateDirectory((Join-Path $root 'assets'))
    $evidence = [IO.Directory]::CreateDirectory((Join-Path $root 'evidence'))
    $records = [Collections.Generic.List[object]]::new()
    function Add-Asset([string]$Kind, [string]$Name, [string]$Body) {
        $file = Join-Path $assets.FullName $Name
        [IO.File]::WriteAllText($file, $Body)
        $records.Add(@{
            name = $Name; type = $Kind; size = (Get-Item -LiteralPath $file).Length
            sha256 = (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
        })
    }
    try {
        $notes = 'Test notes'
        $notesPath = Join-Path $evidence.FullName 'release-notes.md'
        [IO.File]::WriteAllText($notesPath, $notes)
        Add-Asset Setup "DeifinuDesktop-$Channel-Setup.exe" 'setup'
        Add-Asset Portable "DeifinuDesktop-$Channel-Portable.zip" 'portable'
        $types = @('Full')
        if ($Delta) { $types += 'Delta' }
        $entries = foreach ($type in $types) {
            $name = "DeifinuDesktop-$Version-$Channel-$($type.ToLowerInvariant()).nupkg"
            Add-Asset $type $name $type
            @{
                Type = $type; FileName = $name; PackageId = 'DeifinuDesktop'; Version = $Version
                Size = $records[-1].size; SHA256 = $records[-1].sha256; NotesMarkdown = $notes
                SHA1 = (Get-FileHash -LiteralPath (Join-Path $assets.FullName $name) -Algorithm SHA1).Hash
            }
        }
        Add-Asset ReleaseIndex "releases.$Channel.json" (@{ Assets = @($entries) } | ConvertTo-Json -Depth 4)
        $identity = @{
            schemaVersion = 1; packageId = 'DeifinuDesktop'; channel = $Channel; runtimeIdentifier = 'win-x64'
        }
        Add-Asset UpdateManifest "deifinu-updates.$Channel.json" (($identity + @{ indexSha256 = $records[-1].sha256 }) | ConvertTo-Json)
        $lines = foreach ($record in $records) { "$($record.sha256)  $($record.name)" }
        Add-Asset Checksums 'SHA256SUMS.txt' (($lines -join "`n") + "`n")
        $manifest = $identity + @{
            version = $Version; tag = "v$Version"; commitSha = $sha; files = $records.ToArray()
            notesSha256 = (Get-FileHash -LiteralPath $notesPath).Hash.ToLowerInvariant()
        }
        [IO.File]::WriteAllText((Join-Path $evidence.FullName 'release-manifest.json'), ($manifest | ConvertTo-Json -Depth 4))
        $arguments = @{
            Version = $Version; CommitSha = $sha; AssetDirectory = $assets.FullName; EvidenceDirectory = $evidence.FullName
        }
        if ($Rejection) {
            Assert-Rejected { & $publish @arguments -VerifyOnly } $Rejection
            return
        }
        $result = & $publish @arguments -VerifyOnly
        if ($result.Tag -cne "v$Version" -or $result.Prerelease -ne ($Channel -ceq 'beta') -or
            $result.AssetCount -ne $records.Count) { throw 'Unexpected offline verification result.' }
        Assert-Rejected { & $publish @arguments } 'explicit confirmation'
        Assert-Rejected { & $publish @arguments -VerifyOnly -ConfirmDraftUpload } 'cannot be combined'
        [IO.File]::AppendAllText((Join-Path $assets.FullName "releases.$Channel.json"), ' ')
        Assert-Rejected { & $publish @arguments -VerifyOnly } 'differs from the verified artifact'
    } finally {
        foreach ($directory in $assets, $evidence) {
            foreach ($file in $directory.GetFiles()) { $file.Delete() }
            $directory.Delete()
        }
        [IO.Directory]::Delete($root)
    }
}

Test-Draft '0.1.0' 'stable' $false
Test-Draft '0.1.0-rc.8' 'beta' $true
Test-Draft '0.1.0-rc.7' 'beta' $false
Test-Draft '0.1.0' 'stable' $true 'invalid manifest asset'
Test-Draft '0.1.0' 'beta' $false 'evidence does not match'
Test-Draft '0.1.0-rc.8' 'stable' $false 'evidence does not match'
$context = @{ Version = '0.1.0'; Channel = 'stable'; Artifacts = @{ Delta = $null; OlderFull = 'previous' } }
Assert-Rejected {
    & (Join-Path $scripts 'new-release-assets.ps1') -Context $context -CommitSha $sha -OutputDirectory $PSScriptRoot
} 'without a delta or predecessor'
foreach ($invalid in '0.1.0-beta', '0.1.0-RC.1', '0.1.0-rc.01', '00.1.0', '0.1.0+build') {
    Assert-Rejected { Get-ReleaseChannel $invalid } 'canonical'
}
Write-Host 'Verified stable and beta release draft safeguards.'
