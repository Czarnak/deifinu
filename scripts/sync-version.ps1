[CmdletBinding()]
param(
    [switch]$Check,
    [ValidateNotNullOrEmpty()]
    [string]$ReleaseTag
)

$ErrorActionPreference = 'Stop'
$repository = Split-Path -Parent $PSScriptRoot
$versionFile = Join-Path $repository 'Version.props'
$properties = [xml](Get-Content -LiteralPath $versionFile -Raw)
$versions = $properties.SelectNodes('/Project/PropertyGroup/Version')
if ($versions.Count -ne 1 -or [string]::IsNullOrWhiteSpace($versions[0].InnerText)) {
    throw 'Version.props must declare a single non-empty product Version.'
}
$productVersion = $versions[0].InnerText.Trim()

function Test-VersionMatch($Value) {
    return $Value -is [string] -and $Value -ceq $productVersion
}

if ($PSBoundParameters.ContainsKey('ReleaseTag') -and $ReleaseTag -cne "v$productVersion") {
    throw "Release tag '$ReleaseTag' does not match product version '$productVersion' (expected 'v$productVersion')."
}

$packagePath = Join-Path $repository 'web/package.json'
$lockPath = Join-Path $repository 'web/package-lock.json'
$package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json -AsHashtable
$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json -AsHashtable
$rootPackage = $lock['packages']?['']
if ($null -eq $rootPackage) {
    throw 'web/package-lock.json must contain a root package entry.'
}

if ($Check) {
    $webVersions = [ordered]@{
        'web/package.json version' = $package['version']
        'web/package-lock.json version' = $lock['version']
        'web/package-lock.json root package version' = $rootPackage['version']
    }
    foreach ($entry in $webVersions.GetEnumerator()) {
        if (-not (Test-VersionMatch $entry.Value)) {
            throw "$($entry.Key) is '$($entry.Value)' but Version.props specifies '$productVersion'. Run scripts/sync-version.ps1."
        }
    }
    Write-Output "Version metadata matches $productVersion."
    return
}

if (-not (Test-VersionMatch $package['version'])) {
    $package['version'] = $productVersion
    $json = ConvertTo-Json -InputObject $package -Depth 100
    Set-Content -LiteralPath $packagePath -Value ($json.Replace("`r`n", "`n") + "`n") -NoNewline -Encoding utf8
}
if (-not (Test-VersionMatch $lock['version']) -or -not (Test-VersionMatch $rootPackage['version'])) {
    $lock['version'] = $productVersion
    $rootPackage['version'] = $productVersion
    $json = ConvertTo-Json -InputObject $lock -Depth 100
    Set-Content -LiteralPath $lockPath -Value ($json.Replace("`r`n", "`n") + "`n") -NoNewline -Encoding utf8
}
Write-Output "Web package versions synchronized to $productVersion."
