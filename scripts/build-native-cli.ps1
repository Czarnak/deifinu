[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Destination,
    [Parameter(Mandatory)][string]$Manifest,
    [Parameter(Mandatory)][string]$Version
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Invoke-NativeBuildTool([string]$Tool, [string[]]$Arguments) {
    $result = & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) {
        $result | ForEach-Object { Write-Host $_ }
        throw "$Tool failed while building the native CLI (exit $LASTEXITCODE)."
    }
    return ($result -join [Environment]::NewLine).Trim()
}

function Get-WindowsResourceCompiler {
    $key = 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots'
    $installed = Get-ItemPropertyValue -LiteralPath $key -Name KitsRoot10 -ErrorAction SilentlyContinue
    $default = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10'
    foreach ($root in @($installed, $env:WindowsSdkDir, $default)) {
        if ([string]::IsNullOrWhiteSpace($root)) { continue }
        $versions = Get-ChildItem -LiteralPath (Join-Path $root 'bin') -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '\A10\.\d+\.\d+\.\d+\z' } |
            Sort-Object { [version]$_.Name } -Descending
        foreach ($sdk in $versions) {
            $compiler = Join-Path $sdk.FullName 'x64\rc.exe'
            if (Test-Path -LiteralPath $compiler -PathType Leaf) { return $compiler }
        }
    }
    throw 'The Windows SDK x64 resource compiler (rc.exe) was not found.'
}

function Get-ResourceProperty([xml]$Properties, [string]$Name) {
    $nodes = $Properties.SelectNodes("/Project/PropertyGroup/$Name")
    if ($nodes.Count -ne 1 -or [string]::IsNullOrWhiteSpace($nodes[0].InnerText) -or
        $nodes[0].InnerText -match '["\\\x00-\x1f]') {
        throw "Expected a single nonempty resource-safe $Name property."
    }
    return $nodes[0].InnerText.Trim()
}

function Write-VersionResource([string]$Folder, [string]$ProductVersion) {
    $properties = [xml](Get-Content -LiteralPath 'Directory.Build.props' -Raw)
    $company = Get-ResourceProperty $properties 'Authors'
    $product = Get-ResourceProperty $properties 'Product'
    $copyright = Get-ResourceProperty $properties 'Copyright'
    $semantic = [System.Management.Automation.SemanticVersion]::new($ProductVersion)
    $parts = @([uint16]$semantic.Major, [uint16]$semantic.Minor, [uint16]$semantic.Patch, 0)
    $numeric = $parts -join ','
    $fileVersion = $parts -join '.'
    $flags = if ($semantic.PreReleaseLabel) { '0x2L' } else { '0x0L' }
    $source = Join-Path $Folder 'version.rc'
    $resource = Join-Path $Folder 'version.res'
    $definition = @"
1 VERSIONINFO
FILEVERSION $numeric
PRODUCTVERSION $numeric
FILEFLAGSMASK 0x3fL
FILEFLAGS $flags
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "CompanyName", "$company\0"
            VALUE "FileDescription", "Deifinu CLI\0"
            VALUE "FileVersion", "$fileVersion\0"
            VALUE "InternalName", "deifinu-cli\0"
            VALUE "LegalCopyright", "$copyright\0"
            VALUE "OriginalFilename", "deifinu-cli.exe\0"
            VALUE "ProductName", "$product\0"
            VALUE "ProductVersion", "$ProductVersion\0"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"@
    # UTF-16LE with a BOM preserves the non-ASCII copyright on any SDK code page.
    [IO.File]::WriteAllText($source, $definition, [Text.Encoding]::Unicode)
    $null = Invoke-NativeBuildTool (Get-WindowsResourceCompiler) @('/nologo', '/fo', $resource, $source)
    return $resource
}

if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Build the native CLI with x64 PowerShell on Windows.'
}
$publish = Get-Item -LiteralPath $Destination -Force
$manifestFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Manifest)
if ($publish -isnot [IO.DirectoryInfo] -or ($publish.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    @(Get-ChildItem -LiteralPath $publish.FullName -Force).Count) {
    throw 'The native CLI requires a fresh, empty publish directory.'
}
if ((Test-Path -LiteralPath $manifestFile) -or
    $manifestFile.StartsWith(($publish.FullName.TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a new provenance file outside the native CLI publish directory.'
}

$root = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).ProviderPath
$target = 'x86_64-pc-windows-msvc'
$targetDir = Join-Path $root 'target'
Push-Location -LiteralPath $root
try {
    $productVersion = Get-ResourceProperty ([xml](Get-Content -LiteralPath 'Version.props' -Raw)) 'Version'
    if ($Version -cne $productVersion) { throw 'The requested CLI version differs from Version.props.' }
    $pin = [regex]::Matches((Get-Content -LiteralPath 'rust-toolchain.toml' -Raw), '(?m)^\s*channel\s*=\s*"(\d+\.\d+\.\d+)"\s*$')
    if ($pin.Count -ne 1) { throw 'rust-toolchain.toml must pin a single exact Rust release.' }
    $channel = $pin[0].Groups[1].Value
    $toolchain = "$channel-$target"
    $compiler = Invoke-NativeBuildTool rustup @('which', '--toolchain', $toolchain, 'rustc')
    $rustc = Invoke-NativeBuildTool $compiler @('--version')
    if (-not $rustc.StartsWith("rustc $channel ", [StringComparison]::Ordinal)) {
        throw 'The installed Rust compiler differs from rust-toolchain.toml.'
    }
    $revision = Invoke-NativeBuildTool git @('rev-parse', '--verify', 'HEAD')
    $inputs = @('rust', '.cargo', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml',
        'schema', 'Version.props', 'Directory.Build.props', 'src/Deifinu.Core/Doctor/DoctorMessages.resx')
    if (Invoke-NativeBuildTool git (@('status', '--porcelain', '--untracked-files=all', '--') + $inputs)) {
        throw 'Commit the native CLI inputs before recording a staged build revision.'
    }
    $lockHash = (Get-FileHash -LiteralPath 'Cargo.lock' -Algorithm SHA256).Hash.ToLowerInvariant()

    $scratch = [IO.Directory]::CreateTempSubdirectory('deifinu-native-cli-')
    try {
        $resource = Write-VersionResource $scratch.FullName $productVersion
        $flags = @('-Ctarget-feature=+crt-static')
        $prefixes = [ordered]@{
            build = $env:USERPROFILE
            cargo = ($env:CARGO_HOME ?? (Join-Path $env:USERPROFILE '.cargo'))
            rustup = ($env:RUSTUP_HOME ?? (Join-Path $env:USERPROFILE '.rustup'))
            deifinu = $root
        }
        foreach ($entry in $prefixes.GetEnumerator()) {
            $path = [IO.Path]::GetFullPath($entry.Value, $root)
            $flags += "--remap-path-prefix=$path=/$($entry.Key)"
            $flags += "--remap-path-prefix=$($path.Replace('\', '/'))=/$($entry.Key)"
        }

        # Pass flags only to this build. The explicit target separates release
        # objects from host-side build scripts and procedural macros.
        $start = [Diagnostics.ProcessStartInfo]::new('rustup.exe')
        $start.WorkingDirectory = $root
        $start.UseShellExecute = $false
        $start.Environment['RUSTC'] = $compiler
        $start.Environment['RUSTC_WRAPPER'] = ''
        $start.Environment['RUSTC_WORKSPACE_WRAPPER'] = ''
        $start.Environment['CARGO_ENCODED_RUSTFLAGS'] = $flags -join [char]31
        # Tree-sitter's C assertion strings embed absolute paths that Rust
        # cannot remap. Use its release-mode assertions for this target.
        $start.Environment['CFLAGS_x86_64_pc_windows_msvc'] = '/DNDEBUG'
        foreach ($argument in @(
            'run', $toolchain, 'cargo', 'rustc', '--locked', '--release', '--target', $target,
            '--target-dir', $targetDir, '--package', 'deifinu', '--bin', 'deifinu-cli',
            '--', "-Clink-arg=$resource"
        )) {
            $start.ArgumentList.Add($argument)
        }
        $build = [Diagnostics.Process]::Start($start)
        try {
            $build.WaitForExit()
            if ($build.ExitCode -ne 0) { throw "Native CLI build failed (exit $($build.ExitCode))." }
        } finally {
            $build.Dispose()
        }
    } finally {
        [IO.File]::Delete((Join-Path $scratch.FullName 'version.rc'))
        [IO.File]::Delete((Join-Path $scratch.FullName 'version.res'))
        $scratch.Delete()
    }

    $name = 'deifinu-cli.exe'
    $exe = Join-Path $publish.FullName $name
    [IO.File]::Copy((Join-Path $targetDir "$target/release/$name"), $exe, $false)
    $provenance = [ordered]@{
        schemaVersion = 1
        version = $productVersion
        revision = $revision
        target = $target
        rustc = $rustc
        cargoLockSha256 = $lockHash
        files = @([ordered]@{
            path = $name
            sha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
            size = (Get-Item -LiteralPath $exe).Length
        })
    }
    $json = ConvertTo-Json -InputObject $provenance -Depth 4
    $stream = [IO.File]::Open($manifestFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try { $stream.Write([Text.Encoding]::UTF8.GetBytes($json + [Environment]::NewLine)) }
    finally { $stream.Dispose() }
    & (Join-Path $PSScriptRoot 'verify-native-cli.ps1') -CliPublish $publish.FullName -NativeCliManifest $manifestFile
} finally {
    Pop-Location
}
