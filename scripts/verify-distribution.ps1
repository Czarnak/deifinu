[CmdletBinding(DefaultParameterSetName = 'Verify')]
param(
    [Parameter(Mandatory)][string]$Payload,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$AppPublish,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$CliPublish,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$ViewerInventory,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$GuideSource,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$NoticesSource,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$WriteInventory,
    [Parameter(ParameterSetName = 'Stage')][ValidateNotNullOrEmpty()][string]$NativeCliManifest,
    [Parameter(Mandatory, ParameterSetName = 'Verify')][string]$Inventory,
    [Parameter(ParameterSetName = 'Verify')][string]$SupplementalInventory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'distribution-pe-inspection.ps1')

$privateToken = 'S' + 'TX'  # Matches the repository privacy check independently of Git.
$privateContent = [regex]::new("(?<![A-Za-z0-9])$privateToken(?![A-Za-z0-9])")
$personalPath = [regex]::new('(?i)(?:\b[A-Z]:(?:\\+|/)Users(?:\\+|/)(?!(?:Public|Default(?: User)?|All Users)(?:\\+|/))[^\\/\x00\r\n]{1,128}(?:\\+|/)|(?<![\w/])/(?:home|Users)/[\w.-]+/)')
$unsafeName = [regex]::new('(?i)(?:[<>:"\\|?*\p{Cc}\p{Cf}]|[ .]$|^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$))')

function Assert-SafeDistributionPath([string]$RelativePath) {
    if ($privateContent.IsMatch($RelativePath) -or $RelativePath -match '(?i)(?:^|/)(?:priv|\.git|\.env)(?:/|$)') {
        throw 'Private data in a distribution file path.'
    }
    $segments = $RelativePath.Split('/')
    if ($segments.Where({ [string]::IsNullOrEmpty($_) -or $unsafeName.IsMatch($_) }).Count -gt 0) {
        throw 'Unsafe Windows path in the distribution inventory or payload.'
    }
    if ($RelativePath -match '(?i)(?:^|/)(?:ref|\.playwright)(?:/|$)|(?:\.pdb|\.dmp|\.etl|\.trace|\.psd|\.xcf|\.har)$') {
        throw "Build, capture, or editing file in the distribution: '$RelativePath'."
    }
    if ($RelativePath -match '(?i)(?:^|/)Siemens\.[^/]+$') {
        throw "Siemens file in the distribution: '$RelativePath'."
    }
}

function Get-DistributionFiles([string]$Directory) {
    $root = [IO.DirectoryInfo]::new((Get-Item -LiteralPath $Directory -Force).FullName)
    for ($parent = $root; $null -ne $parent; $parent = $parent.Parent) {
        if (-not $parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The distribution must be in ordinary directories without links.'
        }
    }
    $entries = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $directories = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $directories.Push($root)
    while ($directories.Count -gt 0) {
        foreach ($entry in $directories.Pop().EnumerateFileSystemInfos()) {
            $relative = [IO.Path]::GetRelativePath($root.FullName, $entry.FullName).Replace('\', '/')
            Assert-SafeDistributionPath $relative
            if (-not $entries.Add($relative)) { throw "Case-insensitive path collision: '$relative'." }
            if ($entry.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) {
                throw "Unexpected link or device in the distribution: '$relative'."
            }
            if ($entry -is [IO.DirectoryInfo]) {
                $directories.Push($entry)
            } else {
                if ($IsWindows -and @(Get-Item -LiteralPath $entry.FullName -Stream '*' | Where-Object Stream -ne ':$DATA').Count -ne 0) {
                    throw "Alternate data stream in the distribution: '$relative'."
                }
                [pscustomobject]@{
                    path = $relative
                    size = $entry.Length
                    fullName = $entry.FullName
                }
            }
        }
    }
}

function Test-PrivateContent([string]$File, [bool]$CheckPersonalPaths) {
    $bytes = [IO.File]::ReadAllBytes($File)
    $views = @([Text.Encoding]::Latin1.GetString($bytes), [Text.Encoding]::Unicode.GetString($bytes))
    if ($bytes.Length -gt 1) { $views += [Text.Encoding]::Unicode.GetString($bytes, 1, $bytes.Length - 1) }
    foreach ($view in $views) {
        if ($privateContent.IsMatch($view)) { return 'Private data' }
        if ($CheckPersonalPaths -and $personalPath.IsMatch($view)) { return 'Personal path' }
    }
    return $null
}

function Add-ExpectedFile {
    param([string]$Path, [string]$Sha256, [long]$Size = -1)

    Assert-SafeDistributionPath $Path
    if ($Sha256 -cnotmatch '\A[0-9a-f]{64}\z' -or $Size -lt -1) { throw "Invalid file digest or length for '$Path'." }
    if ($expected.ContainsKey($Path)) {
        $previous = $expected[$Path]
        if ($previous.sha256 -cne $Sha256 -or $previous.size -ne $Size) {
            throw "Conflicting file in the distribution sources: '$($previous.path)' and '$Path'."
        }
        return
    }
    $expected.Add($Path, [pscustomobject][ordered]@{ path = $Path; size = $Size; sha256 = $Sha256 })
}

function Get-Digest([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Read-DistributionInventory([string]$Path, [string]$Prefix = '', [switch]$AsManifest) {
    $data = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -AsHashtable
    if ($data -isnot [System.Collections.IDictionary] -or $data['schemaVersion'] -isnot [long] -or
        $data.schemaVersion -ne 1 -or $data['version'] -isnot [string] -or
        $data.version -cnotmatch '\A[0-9A-Za-z.-]+\z' -or $data['files'] -isnot [array] -or $data.files.Count -eq 0) {
        throw 'Invalid distribution inventory.'
    }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $data.files) {
        if ($entry -isnot [System.Collections.IDictionary] -or $entry['path'] -isnot [string] -or
            $entry['sha256'] -isnot [string] -or $entry['size'] -isnot [long] -or $entry.size -lt 0) {
            throw 'Invalid file entry in the distribution inventory.'
        }
        if (-not $seen.Add($entry.path)) { throw 'Duplicate file in a distribution inventory.' }
        Add-ExpectedFile -Path ($Prefix + $entry.path) -Sha256 $entry.sha256 -Size $entry.size
    }
    if ($AsManifest) { return $data }
    return $data.version
}

$expected = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
$nativeCli = $PSBoundParameters.ContainsKey('NativeCliManifest')
if ($PSCmdlet.ParameterSetName -eq 'Stage') {
    $hostPublications = [ordered]@{ Deifinu = $AppPublish }
    if ($nativeCli) {
        . (Join-Path $PSScriptRoot 'native-publish-inputs.ps1')
        # Keep the verified revision and file digests bound to the same manifest.
        $manifest = Get-Item -LiteralPath $NativeCliManifest -Force
        $manifestStream = $manifest.OpenRead()
        try {
            & (Join-Path $PSScriptRoot 'verify-native-cli.ps1') -CliPublish $CliPublish -NativeCliManifest $manifest.FullName -Payload $Payload
            $native = Read-DistributionInventory -Path $manifest.FullName -AsManifest
        } finally { $manifestStream.Dispose() }
    } else {
        $hostPublications['deifinu-cli'] = $CliPublish
    }
    foreach ($hostName in $hostPublications.Keys) {
        $folder = $hostPublications[$hostName]
        $hostDataFiles = @("$hostName.deps.json", "$hostName.runtimeconfig.json")
        if ($hostName -ceq 'Deifinu') {
            $hostDataFiles += @('Microsoft.Web.WebView2.Core.xml', 'Microsoft.Web.WebView2.WinForms.xml', 'Microsoft.Web.WebView2.Wpf.xml')
        }
        $hostFiles = @(Get-DistributionFiles $folder)
        if ($nativeCli) { Assert-NativeAppPublish $folder @($hostFiles | ForEach-Object path) }
        foreach ($file in $hostFiles) {
            if ($file.path -match '^(?:wwwroot/|worker/|worker\.lock$)') { continue }
            if ($file.path -match '^(?:guide(?:/|$)|LICENSE$|THIRD-PARTY-NOTICES\.txt$)') {
                throw "Unexpected publish entry belonging to another distribution source: '$($file.path)'."
            }
            if ($file.path -notmatch '\.(?:exe|dll)$' -and $file.path -cnotin $hostDataFiles) {
                throw "Unexpected file in $hostName publish: '$($file.path)'."
            }
            if ($nativeCli -and $file.path -ceq 'Deifinu.exe') {
                $desktop = [IO.File]::OpenRead($file.fullName)
                try {
                    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($file.fullName)
                    if ($info.ProductVersion -cne "$($native.version)+$($native.revision)") {
                        throw 'The desktop executable does not identify the native CLI version and revision.'
                    }
                    $size = $desktop.Length
                    $digest = (Get-FileHash -InputStream $desktop -Algorithm SHA256).Hash.ToLowerInvariant()
                    Add-ExpectedFile $file.path $digest $size
                } finally { $desktop.Dispose() }
                continue
            }
            Add-ExpectedFile $file.path (Get-Digest $file.fullName) $file.size
        }
    }

    $version = Read-DistributionInventory $ViewerInventory 'wwwroot/'
    if ($nativeCli -and $native.version -cne $version) {
        throw 'The native CLI and viewer belong to different package versions.'
    }
    $runtime = Get-Content -LiteralPath (Join-Path $AppPublish 'Deifinu.runtimeconfig.json') -Raw |
        ConvertFrom-Json -AsHashtable
    $switch = $runtime.runtimeOptions.configProperties['Deifinu.PublicUpdates']
    if (($null -ne $switch -and $switch -isnot [bool]) -or ([bool]$switch -ne (-not $version.Contains('-')))) {
        throw "The desktop update defaults do not match the release channel for $version."
    }
    $manifestPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'worker.lock'
    $lockedWorker = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
    Add-ExpectedFile 'worker.lock' (Get-Digest $manifestPath) (Get-Item -LiteralPath $manifestPath).Length
    foreach ($lockedFile in $lockedWorker.files) {
        Add-ExpectedFile "worker/$($lockedFile.path)" $lockedFile.sha256
    }

    $guideFiles = @(Get-DistributionFiles $GuideSource)
    $guidePaths = @($guideFiles | ForEach-Object path)
    $approvedGuidePaths = @(
        'index.html', 'installation.html', 'screen-editor.html', 'screen-editor-cli.html',
        'scripts.html', 'script-reference.html', 'script-diagnostics.html',
        'troubleshooting.html', 'known-limitations.html', 'assets/guide.css'
    )
    foreach ($name in $approvedGuidePaths) {
        if ($name -cnotin $guidePaths) { throw "Missing offline guide file: '$name'." }
    }
    foreach ($file in $guideFiles) {
        if ($file.path -cnotin $approvedGuidePaths) { throw "Unexpected offline guide file: '$($file.path)'." }
        Add-ExpectedFile "guide/$($file.path)" (Get-Digest $file.fullName) $file.size
    }

    $notices = @(Get-DistributionFiles $NoticesSource)
    foreach ($name in 'LICENSE', 'THIRD-PARTY-NOTICES.txt') {
        $notice = @($notices | Where-Object path -CEQ $name)
        if ($notice.Count -ne 1 -or $notice[0].size -eq 0) { throw "Missing desktop notice: '$name'." }
        Add-ExpectedFile $name (Get-Digest $notice[0].fullName) $notice[0].size
    }
} else {
    $version = Read-DistributionInventory $Inventory
    if ($SupplementalInventory -and (Read-DistributionInventory $SupplementalInventory) -cne $version) {
        throw 'The supplemental files belong to a different package version.'
    }
}

# The Rust worker loader requires exact names from worker.lock. Inventory
# replay has no manifest argument, so identify the standalone CLI by its files.
$exactWorkerPaths = $nativeCli -or ($PSCmdlet.ParameterSetName -eq 'Verify' -and
    $expected.ContainsKey('deifinu-cli.exe') -and -not $expected.ContainsKey('deifinu-cli.dll'))
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($file in Get-DistributionFiles $Payload) {
    Assert-DistributionBinary -Path $file.fullName -RelativePath $file.path
    $checkPersonalPaths = $file.path -match '(?:^|/)(?:Deifinu(?:[.-][^/]+)?|deifinu-cli)\.dll$|\.(?:json|txt|xml|config|html|js|css|md)$'
    if ($nativeCli -and $file.path -ieq 'deifinu-cli.exe') { $checkPersonalPaths = $true }
    $finding = Test-PrivateContent $file.fullName $checkPersonalPaths
    if ($finding) { throw "$finding in distribution file '$($file.path)'." }

    if (-not $expected.ContainsKey($file.path)) { throw "Unexpected distribution file '$($file.path)'." }
    $entry = $expected[$file.path]
    if ($exactWorkerPaths -and $file.path -match '^worker(?:/|\.lock$)' -and -not $entry.path.Equals($file.path)) {
        throw "Worker path casing mismatch: expected '$($entry.path)', found '$($file.path)'."
    }
    if (($entry.size -ne -1 -and $entry.size -ne $file.size) -or (Get-Digest $file.fullName) -cne $entry.sha256) {
        throw "Distribution content mismatch for '$($entry.path)'."
    }
    $entry.size = $file.size
    $null = $seen.Add($file.path)
}
foreach ($entry in $expected.Values) {
    if (-not $seen.Contains($entry.path)) { throw "Missing distribution file '$($entry.path)'." }
}

if ($PSCmdlet.ParameterSetName -eq 'Stage') {
    $paths = [string[]]@($expected.Keys)
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    $data = [ordered]@{ schemaVersion = 1; version = $version; files = @($paths | ForEach-Object { $expected[$_] }) }
    $json = ($data | ConvertTo-Json -Depth 4).Replace("`r`n", "`n") + "`n"
    $output = [IO.Path]::GetFullPath($WriteInventory, (Get-Location).ProviderPath)
    $payloadRoot = (Get-Item -LiteralPath $Payload).FullName.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if ($output.StartsWith($payloadRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Store the distribution inventory outside the verified payload.'
    }
    $stream = [IO.File]::Open($output, [IO.FileMode]::CreateNew)
    try { $stream.Write([Text.Encoding]::UTF8.GetBytes($json)) } finally { $stream.Dispose() }
}

Write-Host "Verified $($seen.Count) distribution files for $version."
