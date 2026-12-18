[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ReleaseDirectory,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidateSet('stable', 'beta')][string]$Channel,
    [Parameter(Mandatory)][string]$DistributionInventory,
    [Parameter(Mandatory)][string]$EvidenceDirectory,
    [Parameter(Mandatory)][string]$ExpectedLauncher,
    [Parameter(Mandatory)][string]$ExpectedUpdater,
    [Parameter(Mandatory)][string]$ExpectedSetup,
    [Parameter(Mandatory)][string]$ExpectedIcon,
    [Parameter(Mandatory)][string]$ExpectedReleaseNotes,
    [string]$Predecessor
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$product = 'DeifinuDesktop'
$versionPattern = '\A(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z'
$nuspec = "$product.nuspec"
$unsafeName = [regex]::new('(?i)(?:[<>:"\\|?*\p{Cc}\p{Cf}]|[ .]$|^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$))')
$bundleMarker = [Text.Encoding]::Latin1.GetString([Convert]::FromHexString('94F0B17B6893E02937EB34EF53AAE7D42B54F5707EF5D6F57854983E5E94ED7D'))

function Get-OrdinaryDirectory([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item -isnot [IO.DirectoryInfo]) { throw 'Expected an ordinary packaging directory.' }
    for ($parent = $item; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Packaging directories cannot traverse a link.' }
    }
    return $item.FullName
}

function Get-OrdinaryFile([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item -isnot [IO.FileInfo] -or $item.Attributes -band ([IO.FileAttributes]::Device -bor [IO.FileAttributes]::ReparsePoint)) {
        throw 'Expected an ordinary packaging file without links.'
    }
    $null = Get-OrdinaryDirectory $item.DirectoryName
    return $item
}

function Confirm-SameFile([string]$Actual, [string]$Expected, [string]$Description) {
    if ((Get-FileHash -LiteralPath $Actual -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $Expected -Algorithm SHA256).Hash) {
        throw "$Description does not match the verified bytes."
    }
}

function Read-Metadata($Stream) {
    $settings = [Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    $settings.MaxCharactersInDocument = 1MB
    $reader = [Xml.XmlReader]::Create($Stream, $settings)
    try { return [Xml.Linq.XDocument]::Load($reader, [Xml.Linq.LoadOptions]::PreserveWhitespace) } finally { $reader.Dispose() }
}

function Assert-PackageMetadata($Document, [string]$PackageVersion, [string]$Notes) {
    $namespace = [Xml.Linq.XNamespace]::Get('http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd')
    $metadata = @($Document.Root.Elements($namespace + 'metadata'))
    if ($Document.Root.Name -ne ($namespace + 'package') -or $metadata.Count -ne 1) { throw 'Invalid Velopack package manifest.' }
    $fields = [ordered]@{
        id = $product; title = 'Deifinu'; version = $PackageVersion; channel = $Channel; os = 'win';
        rid = 'win-x64'; machineArchitecture = 'x64'; mainExe = 'Deifinu.exe'; runtimeDependencies = 'webview2'
    }
    if ($PSBoundParameters.ContainsKey('Notes')) { $fields.Add('releaseNotes', "`n$Notes`n") }
    foreach ($key in $fields.Keys) {
        $nodes = @($metadata[0].Elements($namespace + $key))
        if ($nodes.Count -ne 1 -or $nodes[0].HasElements -or $nodes[0].Value -cne $fields[$key]) {
            throw "Unexpected Velopack package manifest field '$key'."
        }
    }
}

function Read-ArchiveManifest([string]$PackagePath, [string]$PackageVersion) {
    $zip = [IO.Compression.ZipFile]::OpenRead($PackagePath)
    try {
        $manifest = @($zip.Entries | Where-Object FullName -IEQ $nuspec)
        if ($manifest.Count -ne 1 -or $manifest[0].FullName -cne $nuspec -or $manifest[0].Length -gt 1MB) {
            throw 'The verified predecessor is missing its unique NuGet manifest.'
        }
        $stream = $manifest[0].Open()
        try { Assert-PackageMetadata (Read-Metadata $stream) $PackageVersion } finally { $stream.Dispose() }
    } finally { $zip.Dispose() }
}

function New-AllowedFiles {
    return ,([Collections.Generic.Dictionary[string, long]]::new([StringComparer]::Ordinal))
}

function Expand-VerifiedArchive([string]$Archive, [string]$Destination, $Allowed) {
    $directories = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($key in $Allowed.Keys) {
        $parts = $key.Split('/')
        for ($count = 1; $count -lt $parts.Count; $count++) {
            $path = $parts[0..($count - 1)] -join '/'
            if ($directories.ContainsKey($path) -and $directories[$path] -cne $path) { throw 'Case collision in the expected archive inventory.' }
            $directories[$path] = $path
        }
    }

    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        # Velopack emits normal ZIP files with forward slashes. Validate all paths and lengths before writing.
        foreach ($entry in $zip.Entries) {
            $folder = $entry.FullName.EndsWith('/', [StringComparison]::Ordinal)
            $name = if ($folder) { $entry.FullName.Substring(0, $entry.FullName.Length - 1) } else { $entry.FullName }
            $parts = $name.Split('/')
            $dosFlags = $entry.ExternalAttributes -band 0xFFFF
            $unixType = ($entry.ExternalAttributes -shr 16) -band 0xF000
            if ($parts.Where({ [string]::IsNullOrEmpty($_) -or $unsafeName.IsMatch($_) }).Count -ne 0 -or
                ($dosFlags -band (0x0400 -bor 0x0040)) -ne 0 -or ($unixType -notin 0, 0x4000, 0x8000) -or
                ($folder -and $unixType -eq 0x8000) -or (-not $folder -and ($unixType -eq 0x4000 -or ($dosFlags -band 0x10)))) {
                throw 'Unsafe Windows path or special file in a Velopack archive.'
            }
            if (-not $seen.Add($name)) { throw "Duplicate path in a Velopack archive: '$name'." }
            if ($folder) {
                if (-not $directories.ContainsKey($name) -or $directories[$name] -cne $name -or $entry.Length -ne 0) {
                    throw "Unexpected directory in a Velopack archive: '$name'."
                }
            } elseif (-not $Allowed.ContainsKey($name) -or $entry.Length -gt [Math]::Abs($Allowed[$name]) -or
                ($Allowed[$name] -ge 0 -and $entry.Length -ne $Allowed[$name])) {
                throw "Unexpected file or file length in a Velopack archive: '$name'."
            }
        }
        foreach ($name in $Allowed.Keys) {
            if (-not $seen.Contains($name)) { throw "Missing file in a Velopack archive: '$name'." }
        }

        $null = [IO.Directory]::CreateDirectory($Destination)
        $buffer = [byte[]]::new(65536)
        foreach ($entry in $zip.Entries) {
            if ($entry.FullName.EndsWith('/')) { continue }
            $path = Join-Path $Destination $entry.FullName
            $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
            $inputStream = $entry.Open()
            try {
                $outputStream = [IO.File]::Open($path, [IO.FileMode]::CreateNew)
                try {
                    $remaining = $entry.Length
                    while ($remaining -gt 0) {
                        $read = $inputStream.Read($buffer, 0, [int][Math]::Min($buffer.Length, $remaining))
                        if ($read -eq 0) { throw 'A Velopack archive entry ended before its declared length.' }
                        $outputStream.Write($buffer, 0, $read)
                        $remaining -= $read
                    }
                    if ($inputStream.ReadByte() -ne -1) { throw 'A Velopack archive entry exceeded its declared length.' }
                } finally { $outputStream.Dispose() }
            } finally { $inputStream.Dispose() }
        }
    } finally { $zip.Dispose() }
}

function Get-NativeSections($Stream) {
    $reader = [Reflection.PortableExecutable.PEReader]::new($Stream, [Reflection.PortableExecutable.PEStreamOptions]::LeaveOpen)
    try {
        $headers = $reader.PEHeaders
        if ($headers.IsDll -or $null -eq $headers.PEHeader -or $reader.get_HasMetadata() -or
            $headers.CoffHeader.Machine -ne [Reflection.PortableExecutable.Machine]::Amd64 -or
            $headers.PEHeader.CertificateTableDirectory.Size -ne 0) {
            throw 'Expected an unsigned x64 native Velopack executable.'
        }
        return $headers
    } finally { $reader.Dispose() }
}

function Assert-NativeTemplate([string]$Actual, [string]$Expected, [string]$Label, [string]$EmbeddedPackage) {
    $actualStream = [IO.File]::OpenRead($Actual)
    $referenceStream = $null
    try {
        $referenceStream = [IO.File]::OpenRead($Expected)
        $actualHeaders = Get-NativeSections $actualStream
        $referenceHeaders = Get-NativeSections $referenceStream
        if ($actualHeaders.PEHeader.AddressOfEntryPoint -ne $referenceHeaders.PEHeader.AddressOfEntryPoint -or
            $actualHeaders.PEHeader.ImageBase -ne $referenceHeaders.PEHeader.ImageBase -or
            $actualHeaders.PEHeader.Subsystem -ne $referenceHeaders.PEHeader.Subsystem) {
            throw "Unexpected $Label PE entry point or subsystem."
        }
        $codeSections = @($actualHeaders.SectionHeaders | Where-Object Name -CNE '.rsrc')
        $referenceSections = @($referenceHeaders.SectionHeaders | Where-Object Name -CNE '.rsrc')
        if ($codeSections.Count -ne $referenceSections.Count) { throw "Unexpected native sections in $Label." }
        $offset = 0L
        $length = 0L
        for ($index = 0; $index -lt $referenceSections.Count; $index++) {
            $from = $referenceSections[$index]
            $to = $codeSections[$index]
            if ($from.Name -cne $to.Name -or $from.SizeOfRawData -ne $to.SizeOfRawData -or
                $from.VirtualSize -ne $to.VirtualSize -or $from.SectionCharacteristics -ne $to.SectionCharacteristics -or
                ($from.Name -cne '.reloc' -and $from.VirtualAddress -ne $to.VirtualAddress)) {
                throw "Unexpected native section layout in $Label."
            }
            $before = [byte[]]::new($from.SizeOfRawData)
            $after = [byte[]]::new($to.SizeOfRawData)
            $referenceStream.Position = $from.PointerToRawData
            $actualStream.Position = $to.PointerToRawData
            $referenceStream.ReadExactly($before, 0, $before.Length)
            $actualStream.ReadExactly($after, 0, $after.Length)
            if ($EmbeddedPackage) {
                $data = [Text.Encoding]::Latin1.GetString($before)
                $marker = $data.IndexOf($bundleMarker, [StringComparison]::Ordinal)
                if ($marker -ge 0) {
                    if ($offset -ne 0 -or $marker -lt 16 -or $marker -ne $data.LastIndexOf($bundleMarker, [StringComparison]::Ordinal)) {
                        throw 'Unexpected Setup bundle marker.'
                    }
                    $offset = [BitConverter]::ToInt64($after, $marker - 16)
                    $length = [BitConverter]::ToInt64($after, $marker - 8)
                    [Array]::Clear($after, $marker - 16, 16)
                }
            }
            if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($before)) -cne
                [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($after))) {
                throw "Unexpected native bytes in $Label section '$($from.Name)'."
            }
        }

        $lastSection = ($actualHeaders.SectionHeaders | ForEach-Object { [long]$_.PointerToRawData + $_.SizeOfRawData } | Measure-Object -Maximum).Maximum
        if ($EmbeddedPackage) {
            if ($offset -ne $lastSection -or $length -ne (Get-Item -LiteralPath $EmbeddedPackage).Length -or $actualStream.Length - $offset -ne $length) {
                throw 'Setup does not contain exactly the expected full-package overlay.'
            }
            $actualStream.Position = $offset
            $bundledDigest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($actualStream))
            if ($bundledDigest -cne (Get-FileHash -LiteralPath $EmbeddedPackage -Algorithm SHA256).Hash) {
                throw 'Setup embeds bytes from a different full package.'
            }
        } elseif ($actualStream.Length -ne $lastSection) {
            throw "Unexpected executable overlay in $Label."
        }
    } finally {
        $actualStream.Dispose()
        if ($referenceStream) { $referenceStream.Dispose() }
    }
}

function Write-SupplementalInventory([string]$Root, [string[]]$Names, [string]$OutputPath) {
    $files = foreach ($name in $Names) {
        $path = Join-Path $Root $name
        [ordered]@{ path = $name; size = (Get-Item -LiteralPath $path).Length; sha256 = (Get-FileHash -LiteralPath $path).Hash.ToLowerInvariant() }
    }
    $data = [ordered]@{ schemaVersion = 1; version = $Version; files = @($files) }
    [IO.File]::WriteAllText($OutputPath, ($data | ConvertTo-Json -Depth 4))
}

function Assert-DeltaPackage([string]$DeltaPath, [string]$BasePath, [string]$FullRoot, [string]$DeltaRoot, $FullFiles) {
    $allowed = New-AllowedFiles
    $rawFiles = [Collections.Generic.List[string]]::new()
    $patchFiles = [Collections.Generic.List[string]]::new()
    $baseZip = [IO.Compression.ZipFile]::OpenRead($BasePath)
    try {
        foreach ($name in $FullFiles.Keys) {
            $currentPath = Join-Path $FullRoot $name
            $size = (Get-Item -LiteralPath $currentPath).Length
            $baseEntry = $baseZip.GetEntry($name)
            if (-not $name.StartsWith('lib/app/', [StringComparison]::Ordinal) -or $null -eq $baseEntry) {
                $allowed.Add($name, $size)
                $rawFiles.Add($name)
                continue
            }
            $identical = $false
            if ($baseEntry.Length -eq $size) {
                $stream = $baseEntry.Open()
                try {
                    $baseHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))
                } finally { $stream.Dispose() }
                $identical = $baseHash -ceq (Get-FileHash -LiteralPath $currentPath).Hash
            }
            if ($identical) {
                $allowed.Add("$name.diff", 0)
                $allowed.Add("$name.shasum", 0)
            } else {
                $allowed.Add("$name.zsdiff", -($size + 1MB))
                $allowed.Add("$name.shasum", -64KB)
                $patchFiles.Add($name)
            }
        }
    } finally { $baseZip.Dispose() }

    Expand-VerifiedArchive $DeltaPath $DeltaRoot $allowed
    foreach ($name in $rawFiles) {
        Confirm-SameFile (Join-Path $DeltaRoot $name) (Join-Path $FullRoot $name) "Delta file '$name'"
    }
    foreach ($name in $patchFiles) {
        $patch = Get-Item -LiteralPath (Join-Path $DeltaRoot "$name.zsdiff")
        $target = Get-Item -LiteralPath (Join-Path $FullRoot $name)
        $hash = (Get-FileHash -LiteralPath $target.FullName -Algorithm SHA1).Hash
        $sidecar = [IO.File]::ReadAllText((Join-Path $DeltaRoot "$name.shasum"))
        if ($patch.Length -eq 0 -or $sidecar -cne "$hash $($target.Name).shasum $($target.Length)") {
            throw "Delta checksum record disagrees with the verified full-package file '$name'."
        }
    }
}

if ($Version -cnotmatch $versionPattern -or ($Channel -ceq 'beta') -ne $Version.Contains('-')) {
    throw 'The package version and channel do not agree.'
}
$currentVersion = [System.Management.Automation.SemanticVersion]::new($Version)
$root = Get-OrdinaryDirectory $ReleaseDirectory
$notes = [IO.File]::ReadAllText((Get-OrdinaryFile $ExpectedReleaseNotes).FullName).Replace("`r`n", "`n")
$icon = Get-OrdinaryFile $ExpectedIcon
$ExpectedLauncher = (Get-OrdinaryFile $ExpectedLauncher).FullName
$ExpectedUpdater = (Get-OrdinaryFile $ExpectedUpdater).FullName
$ExpectedSetup = (Get-OrdinaryFile $ExpectedSetup).FullName
$launcherBytes = [Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($ExpectedLauncher))
if ($launcherBytes -cnotmatch 'current[/\\]Deifinu\.dll\x00') {
    throw 'The trusted portable launcher does not bind directly to current/Deifinu.dll.'
}

$setupName = "$product-$Channel-Setup.exe"
$portableName = "$product-$Channel-Portable.zip"
$fullName = "$product-$Version-$Channel-full.nupkg"
$deltaName = "$product-$Version-$Channel-delta.nupkg"
$feedName = "releases.$Channel.json"
$legacyName = "RELEASES-$Channel"
$assetName = "assets.$Channel.json"
$full = (Get-OrdinaryFile (Join-Path $root $fullName)).FullName
$setup = (Get-OrdinaryFile (Join-Path $root $setupName)).FullName
$portable = (Get-OrdinaryFile (Join-Path $root $portableName)).FullName
$releaseIndex = (Get-OrdinaryFile (Join-Path $root $feedName)).FullName
$delta = $null
$olderFull = $null
$feed = Get-Content -LiteralPath $releaseIndex -Raw | ConvertFrom-Json -AsHashtable
if ($feed -isnot [Collections.IDictionary] -or $feed['Assets'] -isnot [array] -or $feed.Assets.Count -notin 1, 2, 3) {
    throw 'Unexpected Velopack release index.'
}

$entries = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($entry in $feed.Assets) {
    if ($entry -isnot [Collections.IDictionary] -or $entry['PackageId'] -cne $product -or
        $entry['Version'] -cnotmatch $versionPattern -or $entry['Type'] -cnotin 'Full', 'Delta' -or
        $entry['SHA1'] -notmatch '\A[0-9a-f]{40}\z' -or $entry['SHA256'] -notmatch '\A[0-9a-f]{64}\z' -or
        $entry['Size'] -isnot [long] -or $entry.Size -le 0) { throw 'Invalid package record in the Velopack release index.' }
    $entryName = "$product-$($entry.Version)-$Channel-$($entry.Type.ToLowerInvariant()).nupkg"
    if ($entry['FileName'] -cne $entryName -or $entries.ContainsKey($entryName)) { throw 'Unexpected or duplicate Velopack package filename.' }
    $path = Get-OrdinaryFile (Join-Path $root $entryName)
    if ($path.Length -ne $entry.Size -or (Get-FileHash -LiteralPath $path.FullName -Algorithm SHA1).Hash -ne $entry.SHA1 -or
        (Get-FileHash -LiteralPath $path.FullName -Algorithm SHA256).Hash -ne $entry.SHA256) {
        throw "Velopack release entry does not match '$entryName'."
    }
    $entries.Add($entryName, $entry)
    if ($entryName -ceq $fullName) { continue }
    if ($entryName -ceq $deltaName -and $Predecessor) {
        $delta = $path.FullName
    } elseif ($entry.Type -ceq 'Full' -and $Predecessor -and -not $olderFull -and
        ($entry.Version.Contains('-') -eq ($Channel -ceq 'beta')) -and
        ([System.Management.Automation.SemanticVersion]::new($entry.Version) -lt $currentVersion)) {
        $predecessorFile = Get-OrdinaryFile $Predecessor
        if ($predecessorFile.Name -cne $entryName) { throw 'Unexpected predecessor package filename.' }
        Confirm-SameFile $path.FullName $predecessorFile.FullName 'Published predecessor package'
        Read-ArchiveManifest $path.FullName $entry.Version
        $olderFull = $path.FullName
    } else { throw "Unexpected cumulative release entry '$entryName'." }
}
if (-not $entries.ContainsKey($fullName) -or ($Predecessor -and (-not $delta -or -not $olderFull))) {
    throw 'The release index is missing the current full package or the requested predecessor and delta.'
}

$legacy = Get-OrdinaryFile (Join-Path $root $legacyName)
$legacyFiles = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($line in [IO.File]::ReadAllLines($legacy.FullName)) {
    if ($line -notmatch '\A(?<hash>[0-9a-fA-F]{40}) (?<name>[^ ]+) (?<size>[0-9]+)\z' -or
        -not $entries.ContainsKey($Matches.name) -or -not $legacyFiles.Add($Matches.name)) { throw 'Invalid legacy Velopack release index entry.' }
    $entry = $entries[$Matches.name]
    if ($entry.Type -cne 'Full' -or $entry.FileName -cne $Matches.name -or $entry.SHA1 -ne $Matches.hash -or $entry.Size -ne [long]$Matches.size) {
        throw 'Legacy Velopack release entry disagrees with the JSON feed.'
    }
}
if ($legacyFiles.Count -ne $(if ($olderFull) { 2 } else { 1 })) { throw 'Legacy Velopack release index is missing a full package.' }

$assets = [ordered]@{ $setupName = 'Installer'; $portableName = 'Portable'; $fullName = 'Full' }
if ($delta) { $assets.Add($deltaName, 'Delta') }
$listed = Get-Content -LiteralPath (Get-OrdinaryFile (Join-Path $root $assetName)).FullName -Raw | ConvertFrom-Json -AsHashtable -NoEnumerate
if ($listed -isnot [array] -or $listed.Count -ne $assets.Count) { throw 'Unexpected Velopack build asset manifest.' }
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($asset in $listed) {
    if ($asset -isnot [Collections.IDictionary] -or $asset['RelativeFileName'] -cnotin $assets.Keys -or
        $assets[$asset.RelativeFileName] -cne $asset['Type'] -or -not $seen.Add($asset.RelativeFileName)) {
        throw 'Unexpected entry in the Velopack build asset manifest.'
    }
}
$expectedReleaseFiles = @($feedName, $legacyName, $assetName) + @($assets.Keys)
if ($olderFull) { $expectedReleaseFiles += Split-Path -Leaf $olderFull }
foreach ($entry in Get-ChildItem -LiteralPath $root -Force) {
    if ($entry -isnot [IO.FileInfo] -or $entry.Name -cnotin $expectedReleaseFiles) { throw "Unexpected Velopack release file '$($entry.Name)'." }
}

$inventoryPath = (Get-OrdinaryFile $DistributionInventory).FullName
$inventoryData = Get-Content -LiteralPath $inventoryPath -Raw | ConvertFrom-Json -AsHashtable
if ($inventoryData.version -cne $Version) { throw 'The payload inventory belongs to a different package version.' }
$fullAllowed = New-AllowedFiles
$portableAllowed = New-AllowedFiles
foreach ($record in $inventoryData.files) {
    $fullAllowed.Add("lib/app/$($record.path)", $record.size)
    $portableAllowed.Add("current/$($record.path)", $record.size)
}
foreach ($path in '[Content_Types].xml', $nuspec, '_rels/.rels', 'lib/app/sq.version') { $fullAllowed.Add($path, -1MB) }
$fullAllowed.Add('setup.ico', $icon.Length)
$fullAllowed.Add('lib/app/Deifinu_ExecutionStub.exe', -16MB)
$fullAllowed.Add('lib/app/Squirrel.exe', -16MB)
$portableAllowed.Add('.portable', 0)
$portableAllowed.Add('current/sq.version', -1MB)
$portableAllowed.Add('Deifinu.exe', -16MB)
$portableAllowed.Add('Update.exe', -16MB)

$evidence = [IO.Path]::GetFullPath($EvidenceDirectory, (Get-Location).ProviderPath)
if (Test-Path -LiteralPath $evidence) { throw 'Velopack verification needs a fresh evidence directory.' }
$null = Get-OrdinaryDirectory ([IO.Path]::GetDirectoryName($evidence))
$fullRoot = Join-Path $evidence 'full'
$portableRoot = Join-Path $evidence 'portable'
Expand-VerifiedArchive $full $fullRoot $fullAllowed
Expand-VerifiedArchive $portable $portableRoot $portableAllowed

$fullPayload = Join-Path $fullRoot 'lib/app'
$portablePayload = Join-Path $portableRoot 'current'
$fullManifest = Join-Path $fullRoot $nuspec
$manifestStream = [IO.File]::OpenRead($fullManifest)
try { Assert-PackageMetadata (Read-Metadata $manifestStream) $Version $notes } finally { $manifestStream.Dispose() }
Confirm-SameFile (Join-Path $fullRoot 'setup.ico') $icon.FullName 'Packaged icon'
Confirm-SameFile (Join-Path $fullPayload 'sq.version') $fullManifest 'Full package application manifest'
Confirm-SameFile (Join-Path $portablePayload 'sq.version') $fullManifest 'Portable application manifest'
Confirm-SameFile (Join-Path $portableRoot 'Deifinu.exe') (Join-Path $fullPayload 'Deifinu_ExecutionStub.exe') 'Portable launcher'
Confirm-SameFile (Join-Path $portableRoot 'Update.exe') (Join-Path $fullPayload 'Squirrel.exe') 'Portable updater'
Assert-NativeTemplate (Join-Path $portableRoot 'Deifinu.exe') $ExpectedLauncher 'portable launcher'
Assert-NativeTemplate (Join-Path $portableRoot 'Update.exe') $ExpectedUpdater 'Velopack updater'
Assert-NativeTemplate $setup $ExpectedSetup 'Velopack Setup' $full
if ($delta) { Assert-DeltaPackage $delta $olderFull $fullRoot (Join-Path $evidence 'delta') $fullAllowed }

$fullInventory = Join-Path $evidence 'full-supplemental.json'
$portableInventory = Join-Path $evidence 'portable-supplemental.json'
Write-SupplementalInventory $fullPayload @('sq.version', 'Deifinu_ExecutionStub.exe', 'Squirrel.exe') $fullInventory
Write-SupplementalInventory $portablePayload @('sq.version') $portableInventory
$distributionCheck = Join-Path $PSScriptRoot 'verify-distribution.ps1'
& $distributionCheck -Payload $fullPayload -Inventory $inventoryPath -SupplementalInventory $fullInventory
& $distributionCheck -Payload $portablePayload -Inventory $inventoryPath -SupplementalInventory $portableInventory

[pscustomobject][ordered]@{
    Setup = $setup; Portable = $portable; Full = $full; Delta = $delta; ReleaseIndex = $releaseIndex; OlderFull = $olderFull;
    PortableRoot = $portableRoot; FullPayload = $fullPayload; PortableSupplementalInventory = $portableInventory
}
