[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$AppPublish,
    [Parameter(Mandatory)][string]$CliPublish,
    [Parameter(Mandatory)][string]$Destination,
    [ValidateNotNullOrEmpty()][string]$NativeCliManifest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-OrdinaryDirectory {
    param([string]$Path, [string]$Label)

    if (-not [IO.Path]::IsPathFullyQualified($Path)) {
        throw "$Label must be an absolute directory: '$Path'."
    }
    $resolvedPath = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Path))
    if ($resolvedPath -match '^\\\\[?.]\\') {
        throw "$Label must use a regular Windows filesystem path: '$Path'."
    }
    $root = [IO.DirectoryInfo]::new($resolvedPath)
    if (-not $root.Exists) {
        throw "$Label directory does not exist: '$resolvedPath'."
    }
    for ($directory = $root; $null -ne $directory; $directory = $directory.Parent) {
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "$Label traverses a reparse point: '$($directory.FullName)'."
        }
    }
    return $root
}

function Test-AtOrBelowDirectory {
    param([IO.DirectoryInfo]$Child, [IO.DirectoryInfo]$Parent)

    for ($directory = $Child; $null -ne $directory; $directory = $directory.Parent) {
        if ([string]::Equals($directory.FullName, $Parent.FullName, [StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Add-PublishedDirectory {
    param(
        [IO.DirectoryInfo]$Directory,
        [string]$Source,
        [AllowEmptyString()][string]$RelativeDirectory,
        [string]$TargetDirectory,
        [Collections.Generic.Dictionary[string, object]]$SourceEntries,
        [Collections.Generic.Dictionary[string, object]]$MergedEntries
    )

    foreach ($item in $Directory.EnumerateFileSystemInfos()) {
        $relativePath = [IO.Path]::Combine($RelativeDirectory, $item.Name)
        if ($item.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) {
            throw "$Source path '$relativePath' is a reparse point or device."
        }
        # Win32 reserves these device names even with an extension or a superscript COM/LPT digit.
        if ($item.Name -match '[<>:"/\\|?*\x00-\x1f]' -or $item.Name -match '[. ]$' -or
            $item.Name -match '^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)') {
            throw "$Source path '$relativePath' contains an unsafe Windows name."
        }

        $entry = [pscustomobject]@{
            Source = $Source
            RelativePath = $relativePath
            FullName = $item.FullName
            IsDirectory = $item -is [IO.DirectoryInfo]
            Target = [IO.Path]::Combine($TargetDirectory, $item.Name)
        }

        $previous = $null
        if ($SourceEntries.TryGetValue($relativePath, [ref]$previous)) {
            throw "$Source publish has paths that differ only by case: '$($previous.RelativePath)' and '$relativePath'."
        }
        $SourceEntries.Add($relativePath, $entry)

        if ($MergedEntries.TryGetValue($relativePath, [ref]$previous)) {
            $conflict = "$($previous.Source) path '$($previous.RelativePath)' and $Source path '$relativePath'"
            if ($previous.IsDirectory -ne $entry.IsDirectory) {
                throw "File/directory conflict between $conflict."
            }
            if (-not $entry.IsDirectory) {
                $previousHash = (Get-FileHash -LiteralPath $previous.FullName -Algorithm SHA256).Hash
                $sourceHash = (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash
                if ($previousHash -ne $sourceHash) {
                    throw "SHA-256 mismatch between $conflict."
                }
            }
            $entry.Target = $previous.Target
        } else {
            $MergedEntries.Add($relativePath, $entry)
        }

        if ($entry.IsDirectory) {
            Add-PublishedDirectory $item $Source $relativePath $entry.Target $SourceEntries $MergedEntries
        }
    }
}

function Add-PublishedHost {
    param(
        [IO.DirectoryInfo]$Directory,
        [string]$Source,
        [string]$HostName,
        [string]$TargetDirectory,
        [Collections.Generic.Dictionary[string, object]]$MergedEntries
    )

    $sourceEntries = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    Add-PublishedDirectory $Directory $Source '' $TargetDirectory $sourceEntries $MergedEntries

    $requiredFiles = @("$HostName.exe", "$HostName.dll", "$HostName.deps.json", "$HostName.runtimeconfig.json", 'worker.lock',
        [IO.Path]::Combine('worker', 'Deifinu.Worker.exe'))
    foreach ($name in $requiredFiles) {
        if (-not $sourceEntries.ContainsKey($name) -or $sourceEntries[$name].IsDirectory) {
            throw "$Source publish is missing required file '$name'."
        }
    }
}

$appDirectory = Get-OrdinaryDirectory $AppPublish 'App publish'
$cliDirectory = Get-OrdinaryDirectory $CliPublish 'CLI publish'
$destinationDirectory = Get-OrdinaryDirectory $Destination 'Destination'

if ((Test-AtOrBelowDirectory $appDirectory $cliDirectory) -or (Test-AtOrBelowDirectory $cliDirectory $appDirectory) -or
    (Test-AtOrBelowDirectory $destinationDirectory $appDirectory) -or (Test-AtOrBelowDirectory $appDirectory $destinationDirectory) -or
    (Test-AtOrBelowDirectory $destinationDirectory $cliDirectory) -or (Test-AtOrBelowDirectory $cliDirectory $destinationDirectory)) {
    throw 'App publish, CLI publish, and the destination must be separate, non-overlapping directories.'
}
if ($destinationDirectory.EnumerateFileSystemInfos() | Select-Object -First 1) {
    throw "Destination must be empty: '$($destinationDirectory.FullName)'."
}

$nativeCli = $PSBoundParameters.ContainsKey('NativeCliManifest')
if ($nativeCli) {
    . (Join-Path $PSScriptRoot 'native-publish-inputs.ps1')
    $verifyNative = Join-Path $PSScriptRoot 'verify-native-cli.ps1'
    & $verifyNative -CliPublish $cliDirectory.FullName -NativeCliManifest $NativeCliManifest
}

$mergedEntries = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
Add-PublishedHost $appDirectory 'App' 'Deifinu' $destinationDirectory.FullName $mergedEntries
if ($nativeCli) {
    $appFiles = foreach ($entry in $mergedEntries.Values) {
        if (-not $entry.IsDirectory) { $entry.RelativePath.Replace('\', '/') }
    }
    Assert-NativeAppPublish $appDirectory.FullName $appFiles
    # Do not let the managed hosts' byte-identical file sharing rule admit a
    # second CLI from the App or any additional worker files from the CLI.
    $cliEntries = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    Add-PublishedDirectory $cliDirectory 'CLI' '' $destinationDirectory.FullName $cliEntries $mergedEntries
    if ($cliEntries.Count -ne 1 -or -not $cliEntries.ContainsKey('deifinu-cli.exe') -or
        $cliEntries['deifinu-cli.exe'].IsDirectory) {
        throw 'The native CLI publish must contain only deifinu-cli.exe.'
    }
} else {
    Add-PublishedHost $cliDirectory 'CLI' 'deifinu-cli' $destinationDirectory.FullName $mergedEntries
}

foreach ($entry in $mergedEntries.Values) {
    if ($entry.IsDirectory) {
        $null = [IO.Directory]::CreateDirectory($entry.Target)
    } else {
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($entry.Target))
        [IO.File]::Copy($entry.FullName, $entry.Target)
    }
}

if ($nativeCli) {
    Assert-AppWorker $destinationDirectory.FullName
    & $verifyNative -CliPublish $cliDirectory.FullName -NativeCliManifest $NativeCliManifest -Payload $destinationDirectory.FullName
}
