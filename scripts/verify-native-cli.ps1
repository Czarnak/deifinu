[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$CliPublish,
    [Parameter(Mandatory)][string]$NativeCliManifest,
    [string]$Payload
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Native CLI verification requires Windows.' }

$repository = Split-Path -Parent $PSScriptRoot
$version = ([xml](Get-Content -LiteralPath (Join-Path $repository 'Version.props') -Raw)).Project.PropertyGroup.Version
$product = ([xml](Get-Content -LiteralPath (Join-Path $repository 'Directory.Build.props') -Raw)).Project.PropertyGroup
$exeName = 'deifinu-cli.exe'

function Get-OrdinaryDirectory([string]$Path) {
    $directory = Get-Item -LiteralPath $Path -Force
    if ($directory -isnot [IO.DirectoryInfo]) { throw 'Expected a native CLI staging directory.' }
    for ($parent = $directory; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Native CLI staging directories must not traverse links.'
        }
    }
    return $directory
}

function Assert-OrdinaryFile([IO.FileSystemInfo]$File) {
    if ($File -isnot [IO.FileInfo] -or
        ($File.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) -or
        (Get-Item -LiteralPath $File.FullName -Force).LinkType -or
        @(Get-Item -LiteralPath $File.FullName -Stream '*' | Where-Object Stream -ne ':$DATA').Count) {
        throw 'Expected a regular native CLI file without links or alternate data streams.'
    }
}

function Read-NativeCliManifest {
    $manifest = Get-Item -LiteralPath $NativeCliManifest -Force
    Assert-OrdinaryFile $manifest
    $null = Get-OrdinaryDirectory $manifest.DirectoryName
    # Check types, exact member names and counts so duplicate JSON fields cannot mask a mismatch.
    $json = [Text.Json.JsonDocument]::Parse([IO.File]::ReadAllText($manifest.FullName))
    try {
        $data = $json.RootElement
        $files = @($data.GetProperty('files').EnumerateArray())
        if (@($data.EnumerateObject()).Count -ne 7 -or $data.GetProperty('schemaVersion').GetInt32() -ne 1 -or
            $files.Count -ne 1 -or @($files[0].EnumerateObject()).Count -ne 3 -or
            -not $exeName.Equals($files[0].GetProperty('path').GetString())) {
            throw 'Unexpected native CLI manifest inventory.'
        }
        $size = $files[0].GetProperty('size').GetInt64()
        $digest = $files[0].GetProperty('sha256').GetString()
        if ($size -le 0 -or $digest -cnotmatch '\A[0-9a-f]{64}\z') {
            throw 'Invalid native CLI manifest size or SHA-256.'
        }
        $revision = git -C $repository rev-parse --verify HEAD
        if ($LASTEXITCODE -ne 0 -or $revision -cnotmatch '\A[0-9a-f]{40}\z') {
            throw 'Cannot determine the native CLI source revision.'
        }
        $target = 'x86_64-pc-windows-msvc'
        $toolchain = Get-Content -LiteralPath (Join-Path $repository 'rust-toolchain.toml') -Raw
        $pin = [regex]::Matches($toolchain, '(?m)^\s*channel\s*=\s*"(\d+\.\d+\.\d+)"\s*$')
        if ($pin.Count -ne 1) { throw 'Expected an exact Rust compiler pin.' }
        $channel = $pin[0].Groups[1].Value
        $compiler = rustup run "$channel-$target" rustc --version
        if ($LASTEXITCODE -ne 0 -or -not $compiler.StartsWith("rustc $channel ", [StringComparison]::Ordinal)) {
            throw 'Cannot identify the pinned Rust compiler.'
        }
        $lock = (Get-FileHash -LiteralPath (Join-Path $repository 'Cargo.lock') -Algorithm SHA256).Hash.ToLowerInvariant()
        if (-not $version.Equals($data.GetProperty('version').GetString()) -or
            -not $revision.Equals($data.GetProperty('revision').GetString()) -or
            -not $target.Equals($data.GetProperty('target').GetString()) -or
            -not $compiler.Equals($data.GetProperty('rustc').GetString()) -or
            -not $lock.Equals($data.GetProperty('cargoLockSha256').GetString())) {
            throw 'Native CLI provenance does not match the repository, toolchain or lockfile.'
        }
        return [pscustomobject]@{ Size = $size; Sha256 = $digest; Manifest = $manifest.FullName }
    } finally { $json.Dispose() }
}

function Assert-NativeCliMetadata([string]$Path) {
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
    $fixed = ($version -split '[-+]', 2)[0] + '.0'
    $fileParts = $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart
    $productParts = $info.ProductMajorPart, $info.ProductMinorPart, $info.ProductBuildPart, $info.ProductPrivatePart
    if ($info.OriginalFilename -cne $exeName -or $info.InternalName -cne 'deifinu-cli' -or
        $info.ProductName -cne $product.Product -or $info.FileDescription -cne 'Deifinu CLI' -or
        $info.CompanyName -cne $product.Authors -or $info.LegalCopyright -cne $product.Copyright -or
        $info.ProductVersion -cne $version -or $info.FileVersion -cne $fixed -or
        ($fileParts -join '.') -cne $fixed -or ($productParts -join '.') -cne $fixed) {
        throw 'Native CLI version or product metadata mismatch.'
    }
}

function Assert-NativeCliImports([Reflection.PortableExecutable.PEReader]$Image) {
    $headers = $Image.get_PEHeaders()
    $pe = $headers.PEHeader
    $flags = $headers.CoffHeader.Characteristics
    if ($headers.CoffHeader.Machine -ne [Reflection.PortableExecutable.Machine]::Amd64 -or
        $null -eq $pe -or $pe.Magic -ne [Reflection.PortableExecutable.PEMagic]::PE32Plus -or
        $pe.Subsystem -ne [Reflection.PortableExecutable.Subsystem]::WindowsCui -or
        -not ($flags -band [Reflection.PortableExecutable.Characteristics]::ExecutableImage) -or
        ($flags -band [Reflection.PortableExecutable.Characteristics]::Dll) -or
        $pe.CorHeaderTableDirectory.RelativeVirtualAddress -or $pe.CorHeaderTableDirectory.Size -or
        $Image.get_HasMetadata()) {
        throw 'Expected a native Windows x64 console executable.'
    }
    # Only ordinary imports from the reviewed Windows system libraries are supported.
    $allowed = @(
        'advapi32.dll', 'api-ms-win-core-synch-l1-2-0.dll', 'bcrypt.dll', 'bcryptprimitives.dll',
        'combase.dll', 'kernel32.dll', 'ntdll.dll', 'shell32.dll'
    )
    $table = $pe.ImportTableDirectory
    if ($pe.DelayImportTableDirectory.RelativeVirtualAddress -or $pe.DelayImportTableDirectory.Size -or
        $pe.BoundImportTableDirectory.RelativeVirtualAddress -or $pe.BoundImportTableDirectory.Size -or
        $table.RelativeVirtualAddress -le 0 -or $table.Size -lt 40 -or $table.Size -gt 5120 -or $table.Size % 20) {
        throw 'Invalid or unsupported native CLI import table.'
    }
    # IMAGE_IMPORT_DESCRIPTOR has five DWORDs, the fourth points to the NUL-terminated library name.
    $rows = [byte[]]$Image.GetSectionData($table.RelativeVirtualAddress).GetContent(0, $table.Size)
    for ($offset = 0; $offset -lt $rows.Length - 20; $offset += 20) {
        $nameRva = [BitConverter]::ToInt32($rows, $offset + 12)
        if ($nameRva -le 0) { throw 'Invalid native CLI import descriptor.' }
        $section = $Image.GetSectionData($nameRva)
        $bytes = [byte[]]$section.GetContent(0, [Math]::Min(256, $section.Length))
        $length = [Array]::IndexOf($bytes, [byte]0)
        if ($length -le 0) { throw 'Invalid native CLI import name.' }
        $name = [Text.Encoding]::ASCII.GetString($bytes, 0, $length).ToLowerInvariant()
        if ($name -cnotmatch '\A[a-z0-9._-]+\z') { throw 'Invalid native CLI import name.' }
        if ($name -cnotin $allowed) { throw "Unexpected native CLI import '$name'." }
    }
    if ($rows[$offset..($rows.Length - 1)] -ne 0) { throw 'Unterminated native CLI import table.' }
}

function Assert-NativeCliPrivacy([string]$Path) {
    # Rust and native dependencies can embed source paths in either encoding, including unaligned UTF-16.
    $bytes = [IO.File]::ReadAllBytes($Path)
    $privateToken = 'S' + 'TX'
    $private = [regex]::new("(?<![A-Za-z0-9])$privateToken(?![A-Za-z0-9])")
    $volume = '(?:[a-z]:|\\\\[^\\/\x00\r\n]{1,253}(?:[\\/][^\\/\x00\r\n]{1,128})?)'
    $personal = [regex]::new('(?i)(?:' + $volume + '[\\/]+(?:Users|Documents and Settings)[\\/]+|/(?:home|Users)/[\w.-]+/)')
    foreach ($view in [Text.Encoding]::Latin1.GetString($bytes), [Text.Encoding]::Unicode.GetString($bytes),
        [Text.Encoding]::Unicode.GetString($bytes, 1, $bytes.Length - 1)) {
        if ($private.IsMatch($view)) { throw 'Private data in native CLI executable.' }
        if ($personal.IsMatch($view)) { throw 'Personal path in native CLI executable.' }
    }
}

function Assert-NativeCliDigest([IO.FileInfo]$File) {
    if ($File.Length -ne $expected.Size -or
        (Get-FileHash -LiteralPath $File.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected.Sha256) {
        throw 'Native CLI executable size or SHA-256 mismatch.'
    }
}

function Assert-MergedNativeCli {
    $root = Get-OrdinaryDirectory $Payload
    $pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $pending.Push($root)
    $found = $false
    while ($pending.Count) {
        $directory = $pending.Pop()
        foreach ($entry in $directory.EnumerateFileSystemInfos()) {
            if ($entry.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) {
                throw 'Unexpected link or device in the native CLI payload.'
            }
            if ($entry.FullName -eq $expected.Manifest -or $entry.Name -eq 'native-cli.json') {
                throw 'Native CLI provenance must remain outside the merged payload.'
            }
            if ($directory.FullName -ceq $root.FullName -and $entry.Name.Equals($exeName) -and $entry -is [IO.FileInfo]) {
                # Byte identity with the inspected host also covers the merged PE, imports and resources.
                Assert-OrdinaryFile $entry
                Assert-NativeCliDigest $entry
                $found = $true
            } elseif ($entry.Name -match '^deifinu[-.]cli(?:[.]|$)|ClearScript|^Newtonsoft\.Json\.dll$|^editor-cli\.js$') {
                throw 'Unexpected managed CLI remnant or additional CLI host in the merged payload.'
            } elseif ($entry -is [IO.DirectoryInfo]) {
                $pending.Push($entry)
            } elseif ($entry.Length -eq $expected.Size -and
                (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -ceq $expected.Sha256) {
                throw 'Duplicate native CLI binary in the merged payload.'
            }
        }
    }
    if (-not $found) { throw 'Missing native CLI executable in the merged payload.' }
}

$published = Get-OrdinaryDirectory $CliPublish
$entries = @($published.EnumerateFileSystemInfos())
if ($entries.Count -ne 1 -or -not $entries[0].Name.Equals($exeName) -or $entries[0] -isnot [IO.FileInfo]) {
    throw 'Native CLI inventory must contain only deifinu-cli.exe.'
}
$expected = Read-NativeCliManifest
$file = $entries[0]
Assert-OrdinaryFile $file
$stream = $file.OpenRead()
try {
    Assert-NativeCliDigest $file
    $image = [Reflection.PortableExecutable.PEReader]::new($stream)
    try {
        Assert-NativeCliImports $image
        Assert-NativeCliMetadata $file.FullName
        Assert-NativeCliPrivacy $file.FullName
        if ($PSBoundParameters.ContainsKey('Payload')) { Assert-MergedNativeCli }
    } finally { $image.Dispose() }
} finally { $stream.Dispose() }
