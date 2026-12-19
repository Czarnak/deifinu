#requires -Version 7.0
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (!$IsWindows) { throw 'Use the Windows acceptance kit.' }

$kit = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $kit 'acceptance-kit.json'
$manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json -AsHashtable
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    if ($identity.User.Value -cne $manifest.expectedSid) {
        throw 'Sign in to the designated test profile, then run this check in that session.'
    }
} finally {
    $identity.Dispose()
}

$supplement = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'kit-additions.json') |
    ConvertFrom-Json -AsHashtable
if ($supplement.schemaVersion -ne 1 -or
    (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash -ine $supplement.baseManifestSha256) {
    throw 'The acceptance kit manifest does not match the follow-up kit.'
}

$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$records = @($manifest.files) + @($supplement.files)
foreach ($record in $records) {
    $relative = [string]$record.path
    $parts = $relative -split '/'
    if ($relative -match '[:\\]' -or $parts -contains '' -or $parts -contains '.' -or
        $parts -contains '..' -or !$seen.Add($relative)) {
        throw "Unexpected kit manifest path: $relative"
    }
    $path = $kit
    foreach ($part in $parts) {
        $path = Join-Path $path $part
        $item = Get-Item -Force -LiteralPath $path
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Unexpected link in kit path: $relative"
        }
    }
    if ($item.PSIsContainer -or $item.Length -ne $record.size -or
        (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $record.sha256) {
        throw "Kit file does not match the manifest: $relative"
    }
}

"Verified $($records.Count) kit files for $($manifest.baseVersion) to $($manifest.targetVersion)."
