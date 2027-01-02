# Run from the repository root against a completed -NativeCli -StageOnly build.
# Neither the worker nor either application host is executed here.
#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$StageRoot)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Native CLI staging tests require Windows.' }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).ProviderPath
$scripts = Join-Path $repo 'scripts'
$verifyNative = Join-Path $scripts 'verify-native-cli.ps1'
$verifyDistribution = Join-Path $scripts 'verify-distribution.ps1'
$merge = Join-Path $scripts 'merge-published-hosts.ps1'
$stage = (Resolve-Path -LiteralPath $StageRoot).ProviderPath
$published = Join-Path $stage 'cli'
$manifest = Join-Path $stage 'native-cli.json'
$payload = Join-Path $stage 'portable/current'
$inventory = Join-Path $stage 'distribution-inventory.json'

function Assert-Rejected([scriptblock]$Action, [string]$Reason) {
    try { & $Action | Out-Null }
    catch {
        if (-not $_.Exception.Message.Contains($Reason, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Expected '$Reason' but received '$($_.Exception.Message)'."
        }
        return
    }
    throw "Expected a rejection containing '$Reason'."
}

function Get-FixtureDigest([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Write-FixtureJson([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 10))
}

function New-FixtureDirectory([string]$Name) {
    [IO.Directory]::CreateDirectory((Join-Path $scratch.FullName $Name)).FullName
}

function Invoke-FixtureMerge([string]$Cli, [string]$NativeManifest) {
    $destination = New-FixtureDirectory ([Guid]::NewGuid().ToString('N'))
    $options = @{ AppPublish = $app; CliPublish = $Cli; Destination = $destination }
    if ($NativeManifest) { $options.NativeCliManifest = $NativeManifest }
    & $merge @options | Out-Null
    return $destination
}

function Assert-Notices([string]$Path) {
    $text = [IO.File]::ReadAllText($Path)
    $reviewed = Get-Content -LiteralPath (Join-Path $repo 'docs/rust-distribution-notices.json') -Raw |
        ConvertFrom-Json -AsHashtable
    foreach ($component in 'Microsoft.Web.WebView2', 'System.Text.Json', 'YamlDotNet', 'react',
        "Rust Standard Library $($reviewed.toolchain.version)") {
        if (-not $text.Contains("`n$component ", [StringComparison]::Ordinal)) {
            throw "Missing third-party notice for '$component'."
        }
    }
    foreach ($crate in $reviewed.crates) {
        $heading = "$($crate.name) $($crate.version) ($($crate.spdx))"
        if (-not $text.Contains("`n$heading`n", [StringComparison]::Ordinal)) {
            throw "Missing reviewed crate notice for '$heading'."
        }
    }
    if ($text.Contains('Microsoft.ClearScript', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The native payload still lists the managed CLI scripting engine.'
    }
}

function Assert-DuplicateNoticeRejected([string]$AppPublish) {
    # The notice checker validates publish metadata before looking at the
    # individual assemblies. Copy only the manifests and the relevant DLLs.
    $probe = New-FixtureDirectory 'notice-probe'
    $null = [IO.Directory]::CreateDirectory((Join-Path $probe 'extras'))
    foreach ($name in 'Deifinu.deps.json', 'Deifinu.runtimeconfig.json', 'YamlDotNet.dll') {
        [IO.File]::Copy((Join-Path $AppPublish $name), (Join-Path $probe $name))
    }
    [IO.File]::Copy((Join-Path $probe 'YamlDotNet.dll'), (Join-Path $probe 'extras/YamlDotNet.dll'))
    $output = Join-Path $scratch.FullName 'refused-notices'
    $PSNativeCommandUseErrorActionPreference = $false
    function Assert-NoticeFailure([string]$Expected) {
        $message = & node (Join-Path $scripts 'generate-distribution-notices.mjs') desktop --published-native `
            $probe $published $output 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0 -or -not $message.Contains($Expected)) {
            throw "Expected notice generator rejection '$Expected'. $message"
        }
    }
    Assert-NoticeFailure 'Duplicate native staging App binary:'
    [IO.File]::Delete((Join-Path $probe 'extras/YamlDotNet.dll'))
    $loader = 'runtimes/win-x64/native/WebView2Loader.dll'
    $null = [IO.Directory]::CreateDirectory((Split-Path (Join-Path $probe $loader)))
    [IO.File]::Copy((Join-Path $AppPublish $loader), (Join-Path $probe $loader))
    Assert-NoticeFailure 'Missing native staging WebView2 loader: WebView2Loader.dll'
    $assets = Get-Content -LiteralPath (Join-Path $repo 'src/Deifinu.App/obj/project.assets.json') -Raw | ConvertFrom-Json -AsHashtable
    $webview = @($assets.libraries.Keys | Where-Object { $_ -like 'Microsoft.Web.WebView2/*' })
    if ($webview.Count -ne 1) { throw 'Expected a single WebView2 NuGet package.' }
    $relative = $assets.libraries[$webview[0]].path + '/runtimes/win-x86/native/WebView2Loader.dll'
    $x86 = $assets.packageFolders.Keys | ForEach-Object { Join-Path $_ $relative } |
        Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
    [IO.File]::Copy($x86, (Join-Path $probe 'WebView2Loader.dll'))
    Assert-NoticeFailure 'WebView2 loader differs from the reviewed x64 asset: WebView2Loader.dll'
}

function Assert-AppIdentityRejected([hashtable]$Options) {
    # Keep both versions syntactically valid and the same length so only
    # one field of the desktop product identity changes in each fixture.
    $path = Join-Path $Options.AppPublish 'Deifinu.exe'
    $record = Get-Content -LiteralPath $Options.NativeCliManifest -Raw | ConvertFrom-Json -AsHashtable
    $version = $record.version
    $revision = $record.revision
    $first = if ($version.StartsWith('9')) { '8' } else { '9' }
    $staleVersion = $first + $version.Substring(1)
    $staleRevision = '0' * 40
    $latin = [Text.Encoding]::Latin1
    $bytes = [IO.File]::ReadAllBytes($path)
    $identity = $latin.GetString([Text.Encoding]::Unicode.GetBytes("$version+$revision"))
    foreach ($stale in "$staleVersion+$revision", "$version+$staleRevision") {
        $replacement = $latin.GetString([Text.Encoding]::Unicode.GetBytes($stale))
        $fixture = $latin.GetString($bytes).Replace($identity, $replacement)
        [IO.File]::WriteAllBytes($path, $latin.GetBytes($fixture))
        if ([Diagnostics.FileVersionInfo]::GetVersionInfo($path).ProductVersion -cne $stale) {
            throw 'The test could not prepare a stale desktop product version.'
        }
        Assert-Rejected { & $verifyDistribution @Options } 'The desktop executable does not identify the native CLI version and revision.'
    }
    [IO.File]::WriteAllBytes($path, $bytes)
}

function Assert-WorkerCaseRejected([hashtable]$Options) {
    $directory = $Options.Payload
    $sample = Get-Content -LiteralPath $inventory -Raw | ConvertFrom-Json -AsHashtable
    $sample.files = @($sample.files | Where-Object { [IO.File]::Exists((Join-Path $directory $_.path)) })
    $subset = Join-Path $scratch.FullName 'worker-case.json'
    Write-FixtureJson $subset $sample
    & $verifyDistribution -Payload $directory -Inventory $subset
    # Rename via a distinct intermediate name on case-insensitive volumes.
    $expected = Join-Path $directory 'worker/Deifinu.Contracts.dll'
    $renamed = Join-Path $directory 'worker/deifinu.contracts.dll'
    $intermediate = Join-Path $directory 'worker/fixture.tmp'
    [IO.File]::Move($expected, $intermediate)
    [IO.File]::Move($intermediate, $renamed)
    Assert-Rejected { & $verifyDistribution @Options } 'Worker path casing mismatch'
    Assert-Rejected { & $verifyDistribution -Payload $directory -Inventory $subset } 'Worker path casing mismatch'
    [IO.File]::Move($renamed, $intermediate)
    [IO.File]::Move($intermediate, $expected)
}

# Refresh only the digest for deliberately invalid, never-executed fixture
# bytes. A digest check alone cannot establish valid metadata or imports.
function Assert-RehashedFixtureRejected([string]$Contents, [string]$Reason) {
    if ($Contents.Equals($original, [StringComparison]::Ordinal)) { throw "Missing test input for '$Reason'." }
    [IO.File]::WriteAllBytes($copy, [Text.Encoding]::Latin1.GetBytes($Contents))
    $record = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable
    $record.files[0].sha256 = Get-FixtureDigest $copy
    Write-FixtureJson $altered $record
    Assert-Rejected { & $verifyNative -CliPublish $cli -NativeCliManifest $altered } $Reason
}

$scratch = [IO.Directory]::CreateTempSubdirectory('deifinu-native-stage-')
try {
    # Deliberately omit the inputs that would permit packaging. The guard
    # must fire even before the script examines a release output directory.
    $release = Join-Path $scripts 'build-velopack-release.ps1'
    $probe = New-FixtureDirectory 'release-guard'
    $context = @{ NativeCliManifest = $manifest; StageRoot = $probe }
    foreach ($candidate in $context, ([pscustomobject]$context)) {
        Assert-Rejected {
            & $release -Context $candidate -Icon (Join-Path $probe 'missing.ico')
        } 'Native CLI staging cannot create Velopack releases.'
    }
    if ([IO.Directory]::GetFileSystemEntries($probe).Count) { throw 'The release guard wrote files.' }

    # Reconstruct the exact stage inventory outside the immutable stage.
    $rebuilt = Join-Path $scratch.FullName 'rebuilt.json'
    $stageOptions = @{
        AppPublish = Join-Path $stage 'app'
        CliPublish = $published
        NativeCliManifest = $manifest
        Payload = $payload
        ViewerInventory = Join-Path $stage 'viewer-inventory.json'
        GuideSource = Join-Path $stage 'guide'
        NoticesSource = Join-Path $stage 'desktop-notices'
        WriteInventory = $rebuilt
    }
    & $verifyDistribution @stageOptions
    if ((Get-FixtureDigest $rebuilt) -cne (Get-FixtureDigest $inventory)) {
        throw 'The staged distribution inventory differs from the verified sources.'
    }
    Assert-Notices (Join-Path $payload 'THIRD-PARTY-NOTICES.txt')
    Assert-DuplicateNoticeRejected $stageOptions.AppPublish

    # Start with tiny managed host stand-ins and only the locked worker files.
    $app = New-FixtureDirectory 'app'
    $managed = New-FixtureDirectory 'managed'
    $locked = Get-Content -LiteralPath (Join-Path $repo 'worker.lock') -Raw | ConvertFrom-Json -AsHashtable
    foreach ($entry in $locked.files) {
        $relative = "worker/$($entry.path)"
        $source = Join-Path $stageOptions.AppPublish $relative
        if ((Get-FixtureDigest $source) -cne $entry.sha256) { throw "Unexpected App worker file '$relative'." }
        $target = Join-Path $app $relative
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Copy($source, $target)
    }
    $worker = 'worker/Deifinu.Worker.exe'
    foreach ($folder in $app, $managed) {
        $stem = if ($folder -ceq $app) { 'Deifinu' } else { 'deifinu-cli' }
        foreach ($suffix in 'exe', 'dll', 'deps.json', 'runtimeconfig.json') {
            [IO.File]::WriteAllText((Join-Path $folder "$stem.$suffix"), "synthetic $stem.$suffix")
        }
        [IO.File]::Copy((Join-Path $stageOptions.AppPublish 'worker.lock'), (Join-Path $folder 'worker.lock'))
    }
    $null = [IO.Directory]::CreateDirectory((Join-Path $managed 'worker'))
    [IO.File]::Copy((Join-Path $app $worker), (Join-Path $managed $worker))
    $default = Invoke-FixtureMerge $managed
    if (-not [IO.File]::Exists((Join-Path $default 'deifinu-cli.dll'))) {
        throw 'The default merge did not retain the managed CLI.'
    }
    Assert-Rejected { Invoke-FixtureMerge $published } "CLI publish is missing required file 'deifinu-cli.dll'"

    # The native stage checks the desktop executable's version and revision.
    # Reuse the four host files without copying the full self-contained runtime.
    foreach ($name in 'Deifinu.exe', 'Deifinu.dll', 'Deifinu.deps.json', 'Deifinu.runtimeconfig.json') {
        [IO.File]::Copy((Join-Path $stageOptions.AppPublish $name), (Join-Path $app $name), $true)
    }
    $merged = Invoke-FixtureMerge $published $manifest
    $probeOptions = $stageOptions.Clone()
    $probeOptions.AppPublish = $app
    $probeOptions.Payload = $merged
    $probeOptions.WriteInventory = Join-Path $scratch.FullName 'refused.json'
    Assert-AppIdentityRejected $probeOptions
    Assert-WorkerCaseRejected $probeOptions
    $native = @{ CliPublish = $published; NativeCliManifest = $manifest; Payload = $merged }
    & $verifyNative @native
    if ((Get-FixtureDigest (Join-Path $merged $worker)) -cne (Get-FixtureDigest (Join-Path $app $worker))) {
        throw 'The merged worker differs from the App worker.'
    }
    $sourceHost = Join-Path $published 'deifinu-cli.exe'
    $extra = Join-Path $merged 'other.bin'
    [IO.File]::Copy($sourceHost, $extra)
    Assert-Rejected { & $verifyNative @native } 'Duplicate native CLI binary'
    [IO.File]::Delete($extra)
    $extra = Join-Path $merged 'native-cli.json'
    [IO.File]::Copy($manifest, $extra)
    Assert-Rejected { & $verifyNative @native } 'Native CLI provenance must remain outside'
    [IO.File]::Delete($extra)
    foreach ($name in 'deifinu-cli.dll', 'deifinu-cli.deps.json', 'ClearScript.V8.dll') {
        $extra = Join-Path $merged $name
        [IO.File]::WriteAllText($extra, 'stale')
        Assert-Rejected { & $verifyNative @native } 'Unexpected managed CLI remnant'
        [IO.File]::Delete($extra)
    }
    [IO.File]::AppendAllText((Join-Path $merged 'deifinu-cli.exe'), 'changed')
    Assert-Rejected { & $verifyNative @native } 'Native CLI executable size or SHA-256 mismatch'

    $cli = New-FixtureDirectory 'cli'
    $copy = Join-Path $cli 'deifinu-cli.exe'
    [IO.File]::Copy($sourceHost, $copy)
    $altered = Join-Path $scratch.FullName 'altered.json'
    foreach ($name in 'deifinu-cli.dll', 'unexpected.dll') {
        $extra = Join-Path $cli $name
        [IO.File]::WriteAllText($extra, 'unexpected dependency')
        Assert-Rejected { Invoke-FixtureMerge $cli $manifest } 'Native CLI inventory must contain only'
        [IO.File]::Delete($extra)
    }
    $record = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable
    $record.revision = '0' * 40
    Write-FixtureJson $altered $record
    Assert-Rejected { Invoke-FixtureMerge $cli $altered } 'Native CLI provenance does not match'
    $record = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable
    $record.files += $record.files[0]
    Write-FixtureJson $altered $record
    Assert-Rejected { Invoke-FixtureMerge $cli $altered } 'Unexpected native CLI manifest inventory'

    # Replay the ordinary inventory verifier on just the CLI and its notices.
    $distribution = Get-Content -LiteralPath $inventory -Raw | ConvertFrom-Json -AsHashtable
    $distribution.files = @($distribution.files | Where-Object { $_.path -cin 'deifinu-cli.exe', 'THIRD-PARTY-NOTICES.txt' })
    if ($distribution.files.Count -ne 2) { throw 'Expected a single native CLI and notice file in the distribution inventory.' }
    Write-FixtureJson $altered $distribution
    $notice = Join-Path $cli 'THIRD-PARTY-NOTICES.txt'
    $stagedNotice = Join-Path $payload 'THIRD-PARTY-NOTICES.txt'
    [IO.File]::Copy($stagedNotice, $notice)
    & $verifyDistribution -Payload $cli -Inventory $altered
    [IO.File]::AppendAllText($notice, 'changed')
    Assert-Rejected { & $verifyDistribution -Payload $cli -Inventory $altered } "Distribution content mismatch for 'THIRD-PARTY-NOTICES.txt'"
    [IO.File]::Copy($stagedNotice, $notice, $true)
    [IO.File]::AppendAllText($copy, 'changed')
    Assert-Rejected { & $verifyDistribution -Payload $cli -Inventory $altered } "Distribution content mismatch for 'deifinu-cli.exe'"
    [IO.File]::Delete($notice)
    Assert-Rejected { Invoke-FixtureMerge $cli $manifest } 'Native CLI executable size or SHA-256 mismatch'

    # Latin1 keeps one character per byte, including the UTF-16 resource's NULs.
    $latin = [Text.Encoding]::Latin1
    $original = $latin.GetString([IO.File]::ReadAllBytes($sourceHost))
    $before = $latin.GetString([Text.Encoding]::Unicode.GetBytes('Deifinu CLI'))
    $after = $latin.GetString([Text.Encoding]::Unicode.GetBytes('Deifinu XXX'))
    Assert-RehashedFixtureRejected ($original.Replace($before, $after)) 'Native CLI version or product metadata mismatch'
    Assert-RehashedFixtureRejected ($original.Replace('kernel32.dll', 'bad-test.dll', [StringComparison]::OrdinalIgnoreCase)) "Unexpected native CLI import 'bad-test.dll'"

    $collision = Join-Path $app 'deifinu-cli.exe'
    [IO.File]::Copy($sourceHost, $collision)
    Assert-Rejected { Invoke-FixtureMerge $published $manifest } 'App publish conflicts with the native CLI'
    [IO.File]::Delete($collision)
    $extra = Join-Path $app 'worker/extra.dll'
    [IO.File]::WriteAllText($extra, 'unexpected')
    Assert-Rejected { Invoke-FixtureMerge $published $manifest } 'Unexpected worker entry'
    [IO.File]::Delete($extra)
    $workerLock = Join-Path $app 'worker.lock'
    [IO.File]::AppendAllText($workerLock, ' ')
    Assert-Rejected { Invoke-FixtureMerge $published $manifest } 'Published worker manifest does not match worker.lock'
    [IO.File]::Copy((Join-Path $stageOptions.AppPublish 'worker.lock'), $workerLock, $true)
    [IO.File]::AppendAllText((Join-Path $app $worker), 'changed')
    Assert-Rejected { Invoke-FixtureMerge $published $manifest } 'Worker SHA-256 mismatch'
    [IO.File]::Delete((Join-Path $app $worker))
    Assert-Rejected { Invoke-FixtureMerge $published $manifest } 'App publish is missing required file'

    Write-Host 'Native CLI staging and rejection checks passed.'
} finally {
    $scratch.Refresh()
    if ($scratch.Parent.FullName -ne [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -or
        -not $scratch.Name.StartsWith('deifinu-native-stage-') -or
        ($scratch.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing to clean an unexpected native CLI test directory.'
    }
    $scratch.Delete($true)
}
