[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$AppPublish,
    [Parameter(Mandatory)][string]$Destination,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9]+\.[0-9]+\.[0-9]+\z')][string]$VpkVersion,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9]+\.[0-9]+\.[0-9]+\z')][string]$RuntimeVersion
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not $IsWindows) { throw 'The Deifinu package launcher must be prepared on Windows.' }

$appAssembly = (Get-Item -LiteralPath (Join-Path $AppPublish 'Deifinu.dll') -Force).FullName
$stage = [IO.Path]::GetFullPath($Destination, (Get-Location).ProviderPath).TrimEnd('\', '/')
if (Get-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue) {
    throw 'The copied Velopack tool requires a new staging directory.'
}
$parent = Get-Item -LiteralPath ([IO.Path]::GetDirectoryName($stage)) -Force
if ($parent -isnot [IO.DirectoryInfo]) { throw 'The Velopack staging parent must be an ordinary directory.' }
while ($null -ne $parent) {
    if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'The Velopack staging directory must not traverse a link.'
    }
    $parent = $parent.Parent
}

Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    $listing = & dotnet nuget locals global-packages --list --force-english-output
    if ($LASTEXITCODE -ne 0 -or ($listing -join "`n") -cnotmatch '(?m)^global-packages: (?<path>[^\r\n]+)$') {
        throw 'Could not locate the restored Velopack tool package.'
    }
    $packages = $Matches.path.Trim()
    $package = Join-Path $packages "vpk/$VpkVersion"
    $toolFolder = 'tools/net10.0/any'
    $entryPath = "$toolFolder/vpk.dll"
    $stubPath = 'vendor/stub_x64.exe'
    foreach ($path in $entryPath, $stubPath, 'vendor/update_x64.exe', 'vendor/setup_x64.exe') {
        if (-not (Test-Path -LiteralPath (Join-Path $package $path) -PathType Leaf)) {
            throw "The restored vpk $VpkVersion package is missing '$path'."
        }
    }

    # Velopack extracts this same stub on install and update. Replace it in a disposable copy
    # so the root launcher keeps its direct binding to the application even after an update.
    $null = New-Item -Path $stage -ItemType Directory
    [IO.Directory]::CreateDirectory((Join-Path $stage 'tools/net10.0')) | Out-Null
    foreach ($part in $toolFolder, 'vendor') {
        $source = Get-Item -LiteralPath (Join-Path $package $part) -Force
        if (($source.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-ChildItem -LiteralPath $source.FullName -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1)) {
            throw 'The restored Velopack tool contains a linked directory or file.'
        }
        Copy-Item -LiteralPath $source.FullName -Destination (Join-Path $stage $part) -Recurse -Force
    }

    $launcher = Join-Path $stage $stubPath
    $build = @(
        'msbuild', (Join-Path $PSScriptRoot 'Deifinu.PackageLauncher.proj'), '-nologo', '-verbosity:minimal',
        "-property:DeifinuLauncherAppAssembly=$appAssembly", "-property:DeifinuLauncherPackages=$packages",
        "-property:DeifinuLauncherRuntimeVersion=$RuntimeVersion", "-property:DeifinuLauncherDestination=$launcher"
    )
    & dotnet @build | Write-Host
    if ($LASTEXITCODE -ne 0) { throw 'The SDK failed to prepare the Windows package launcher.' }

    if (-not [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($launcher)).Contains("current/Deifinu.dll`0")) {
        throw 'The staged package launcher does not bind to current/Deifinu.dll.'
    }
    return (Join-Path $stage $entryPath)
} finally {
    Pop-Location
}
