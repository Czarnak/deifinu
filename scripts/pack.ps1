[CmdletBinding()]
param(
    [switch]$PrepareOnly,
    [switch]$StageOnly,
    [switch]$NativeCli,
    [ValidatePattern('\A[0-9a-fA-F]{40}\z')][string]$Baseline,
    [string]$Predecessor,
    [ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$PredecessorSha256
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($NativeCli -and !$StageOnly) {
    throw 'The native CLI is available only in an isolated -StageOnly build.'
}

if (($PrepareOnly -and $StageOnly) -or (($PrepareOnly -or $StageOnly) -and ($Predecessor -or $PredecessorSha256))) {
    throw 'Choose one packaging phase. Predecessors are only used when building Velopack artifacts.'
}
if ([bool]$Predecessor -ne [bool]$PredecessorSha256) { throw 'Supply a predecessor full package and its verified SHA-256 together.' }

function Invoke-PackTool {
    param([string]$Tool, [string[]]$Arguments)

    $result = & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) {
        $result | ForEach-Object { Write-Host $_ }
        throw "$Tool $($Arguments -join ' ') failed (exit $LASTEXITCODE)."
    }
    return ($result -join "`n")
}

function Assert-CommittedFile([string]$RelativePath) {
    $null = & git cat-file -e "HEAD:$RelativePath" 2>$null
    if ($LASTEXITCODE -ne 0) { throw "The packaging checkout must contain committed $RelativePath." }
    $null = & git diff --no-ext-diff --quiet HEAD -- $RelativePath
    if ($LASTEXITCODE -ne 0) { throw "$RelativePath must match the committed file before packaging." }
}

. (Join-Path $PSScriptRoot 'release-notes.ps1')

function Get-PlainDirectory([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) {
        $item = [IO.Directory]::CreateDirectory($Path)
    }
    if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Packaging directories must be ordinary directories without links.'
    }
    return $item.FullName
}

function Publish-DesktopHost([string]$Project, [string]$Destination, [string]$RuntimeVersion) {
    $publishArguments = @(
        'publish', "src/Deifinu.$Project/Deifinu.$Project.csproj",
        '--configuration', 'Release', '--runtime', 'win-x64', '--self-contained', 'true',
        '-p:UseTiaPortalReferenceStubs=true', '-p:DeifinuPackaging=true', "-p:RuntimeFrameworkVersion=$RuntimeVersion",
        '--output', $Destination
    )
    Invoke-PackTool dotnet $publishArguments | Write-Host
}

$repoRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).ProviderPath
Push-Location -LiteralPath $repoRoot
try {
    $sdk = (Get-Content -LiteralPath 'global.json' -Raw | ConvertFrom-Json).sdk.version
    if ([string]::IsNullOrWhiteSpace($sdk)) { throw 'global.json must pin an SDK version.' }
    $actualSdk = (Invoke-PackTool dotnet @('--version')).Trim()
    if ($actualSdk -cne $sdk) { throw "The packaging SDK must be $sdk (found $actualSdk)." }

    $toolManifestPath = '.config/dotnet-tools.json'
    $vpkVersion = (Get-Content -LiteralPath $toolManifestPath -Raw | ConvertFrom-Json).tools.vpk.version
    if ([string]::IsNullOrWhiteSpace($vpkVersion)) { throw 'The local tool manifest must pin vpk.' }
    Invoke-PackTool dotnet @('tool', 'restore', '--tool-manifest', $toolManifestPath) | Write-Host
    $vpkHelp = Invoke-PackTool dotnet @('tool', 'run', 'vpk', '--', '--skip-updates', '-H')
    # Velopack styles its help banner under GitHub Actions even when output is captured.
    $vpkHelp = $vpkHelp -replace '\x1b\[[0-9;]*m', ''
    if ($vpkHelp -cnotmatch ('(?m)^\s*Velopack CLI ' + [regex]::Escape($vpkVersion) + '(?=,|\s|$)')) {
        throw "The restored vpk must report version $vpkVersion."
    }
    Write-Host "Verified packaging SDK $sdk and vpk $vpkVersion."

    Invoke-PackTool pwsh @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'sync-version.ps1'), '-Check') | Write-Host
    $versionProps = [xml](Get-Content -LiteralPath 'Version.props' -Raw)
    $version = $versionProps.SelectSingleNode('/Project/PropertyGroup/Version').InnerText.Trim()
    $versionPattern = '\A(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-(?<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?\z'
    $versionMatch = [regex]::Match($version, $versionPattern)
    if (-not $versionMatch.Success -or ($versionMatch.Groups['prerelease'].Value.Split('.') -match '\A0[0-9]+\z')) {
        throw 'Version.props must declare a canonical package version without build metadata.'
    }
    try { $null = [System.Management.Automation.SemanticVersion]::new($version) }
    catch { throw 'Version.props declares a package version outside the supported numeric range.' }
    $channel = if ($versionMatch.Groups['prerelease'].Success) { 'beta' } else { 'stable' }
    if ($Predecessor -and $channel -ceq 'stable') { throw 'Stable releases are full-only. Omit the predecessor.' }
    $notes = Get-ReleaseNotes (Join-Path $repoRoot 'CHANGELOG.md') $version

    Assert-CommittedFile 'worker.lock'
    $workerArguments = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'verify-worker-lock.ps1'), '-MetadataOnly')
    if ($PSBoundParameters.ContainsKey('Baseline')) { $workerArguments += @('-Baseline', $Baseline) }
    Invoke-PackTool pwsh $workerArguments | Write-Host
    Invoke-PackTool node @('scripts/generate-distribution-notices.mjs', 'desktop', '--inventory-only') | Write-Host

    Assert-CommittedFile 'ref/Siemens.Engineering.Base.dll'
    Assert-CommittedFile 'ref/Siemens.Engineering.WinCCUnified.dll'
    Invoke-PackTool pwsh @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'verify-reference-stubs.ps1'), '-Configuration', 'Release') | Write-Host

    $artifacts = Get-PlainDirectory (Join-Path $repoRoot 'artifacts')
    $pack = Get-PlainDirectory (Join-Path $artifacts 'pack')
    $runName = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture) +
        '-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $stage = Join-Path $pack $runName
    if (Test-Path -LiteralPath $stage) { throw 'A fresh packaging directory could not be allocated.' }
    $null = [IO.Directory]::CreateDirectory($stage)
    $merged = Join-Path $stage 'merged'
    if ($NativeCli) {
        $portable = Get-PlainDirectory (Join-Path $stage 'portable')
        $null = New-Item -ItemType File -Path (Join-Path $portable '.portable')
        $merged = Join-Path $portable 'current'
    }
    $context = [pscustomobject][ordered]@{
        RepositoryRoot = $repoRoot
        StageRoot = $stage
        AppPublish = Get-PlainDirectory (Join-Path $stage 'app')
        CliPublish = Get-PlainDirectory (Join-Path $stage 'cli')
        MergedPayload = Get-PlainDirectory $merged
        ReleaseOutput = Get-PlainDirectory (Join-Path $stage 'release')
        Predecessors = Get-PlainDirectory (Join-Path $stage 'predecessors')
        GuideOutput = Join-Path $stage 'guide'
        NoticesOutput = Join-Path $stage 'desktop-notices'
        ViewerInventory = Join-Path $stage 'viewer-inventory.json'
        DistributionInventory = Join-Path $stage 'distribution-inventory.json'
        Version = $version
        Channel = $channel
        ReleaseNotes = Join-Path $stage 'release-notes.md'
        RuntimeVersion = '10.0.16'
        SdkVersion = $sdk
        VpkVersion = $vpkVersion
    }
    [IO.File]::WriteAllText($context.ReleaseNotes, "$notes`n", [Text.UTF8Encoding]::new($false))

    if ($PrepareOnly) { return $context }

    $web = Get-PlainDirectory (Join-Path $repoRoot 'web')
    $null = Get-PlainDirectory (Join-Path $web 'node_modules')
    $null = Get-PlainDirectory (Join-Path $web 'dist')
    Push-Location -LiteralPath $web
    try {
        Invoke-PackTool npm.cmd @('ci', '--include=dev') | Write-Host
        Invoke-PackTool npm.cmd @('run', 'build') | Write-Host
    } finally {
        Pop-Location
    }
    Invoke-PackTool node @('scripts/generate-distribution-notices.mjs', 'web') | Write-Host
    Invoke-PackTool node @('web/scripts/verify-viewer.mjs', '--inventory', $context.ViewerInventory) | Write-Host
    Invoke-PackTool node @('web/scripts/build-guide.mjs', $context.GuideOutput) | Write-Host

    Publish-DesktopHost 'App' $context.AppPublish $context.RuntimeVersion
    $nativeOptions = @{}
    $noticeMode = '--published'
    $workerSources = @($context.AppPublish, $context.MergedPayload)
    if ($NativeCli) {
        $manifestPath = Join-Path $stage 'native-cli.json'
        & (Join-Path $PSScriptRoot 'build-native-cli.ps1') -Destination $context.CliPublish -Manifest $manifestPath -Version $version | Write-Host
        $nativeOptions.NativeCliManifest = $manifestPath
        $context | Add-Member -NotePropertyName NativeCliManifest -NotePropertyValue $manifestPath
        $noticeMode = '--published-native'
    } else {
        Publish-DesktopHost 'Cli' $context.CliPublish $context.RuntimeVersion
        $workerSources += $context.CliPublish
    }
    & (Join-Path $PSScriptRoot 'merge-published-hosts.ps1') -AppPublish $context.AppPublish `
        -CliPublish $context.CliPublish -Destination $context.MergedPayload @nativeOptions

    $lockedManifestHash = (Get-FileHash -LiteralPath 'worker.lock' -Algorithm SHA256).Hash
    $workers = foreach ($payload in $workerSources) {
        $manifest = Join-Path $payload 'worker.lock'
        if ((Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash -cne $lockedManifestHash) {
            throw "Published worker manifest does not match worker.lock: '$manifest'."
        }
        Join-Path $payload 'worker'
    }
    & (Join-Path $PSScriptRoot 'verify-worker-lock.ps1') -WorkerDirectory $workers

    Invoke-PackTool node @('scripts/generate-distribution-notices.mjs', 'desktop', $noticeMode,
        $context.AppPublish, $context.CliPublish, $context.NoticesOutput) | Write-Host
    $distributionFiles = @($context.GuideOutput, (Join-Path $context.NoticesOutput 'LICENSE'),
        (Join-Path $context.NoticesOutput 'THIRD-PARTY-NOTICES.txt'))
    foreach ($source in $distributionFiles) {
        $destination = Join-Path $context.MergedPayload (Split-Path -Leaf $source)
        if (Test-Path -LiteralPath $destination) { throw "Publish output conflicts with '$destination'." }
        Copy-Item -LiteralPath $source -Destination $destination -Recurse
    }

    $distributionCheck = @{
        AppPublish = $context.AppPublish
        CliPublish = $context.CliPublish
        ViewerInventory = $context.ViewerInventory
        GuideSource = $context.GuideOutput
        NoticesSource = $context.NoticesOutput
        Payload = $context.MergedPayload
        WriteInventory = $context.DistributionInventory
    }
    & (Join-Path $PSScriptRoot 'verify-distribution.ps1') @distributionCheck @nativeOptions

    $editorProbe = Join-Path $context.StageRoot 'editor-smoke'
    $null = [IO.Directory]::CreateDirectory($editorProbe)
    $screen = Join-Path $editorProbe 'Example.screen.hmi.yml'
    $ops = Join-Path $editorProbe 'operations.json'
    $probeOutput = [IO.Directory]::CreateTempSubdirectory('deifinu-editor-smoke-')
    $edited = Join-Path $probeOutput.FullName 'edited'
    $editedScreen = Join-Path $edited 'Example.screen.hmi.yml'
    $screenText = @'
#Version: 2.0
Screens:
  Example:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Rectangle:
            ObjectType: HmiRectangle
            Left: 4 # Keep this comment
'@
    [IO.File]::WriteAllText($screen, $screenText)
    [IO.File]::WriteAllText($ops, '{"screen":"Example","operations":[{"op":"moveItem","item":"Rectangle","left":17}]}')
    $editorResult = Invoke-PackTool (Join-Path $context.MergedPayload 'deifinu-cli.exe') `
        @('edit', 'screen-file', $screen, '--ops', $ops, '--out', $edited) | ConvertFrom-Json -AsHashtable
    if ($editorResult['contract'] -cne '1.0' -or $editorResult['command'] -cne 'edit screen-file' -or
        $editorResult['ok'] -ne $true -or $editorResult['hash'] -cnotmatch '^[0-9a-f]{64}$' -or
        $null -eq $editorResult['changed'] -or $editorResult['changed'].Count -ne 1 -or
        $editorResult['changed'][0] -cne 'Example.screen.hmi.yml' -or
        [IO.File]::ReadAllText($screen) -cne $screenText -or
        [IO.File]::ReadAllText($editedScreen) -cne $screenText.Replace('Left: 4', 'Left: 17')) {
        throw 'The packaged CLI did not complete the screen editor smoke check.'
    }
    [IO.File]::Delete($editedScreen)
    [IO.Directory]::Delete($edited)
    $probeOutput.Delete()
    Write-Host 'Verified the packaged CLI editor on a synthetic screen.'

    if ($NativeCli) {
        & (Join-Path $PSScriptRoot 'verify-distribution.ps1') -Payload $context.MergedPayload -Inventory $context.DistributionInventory
    }

    if (-not $StageOnly) {
        $packArguments = @{
            Context = $context
            Icon = Join-Path $repoRoot 'src/Deifinu.App/Assets/Deifinu.ico'
        }
        if ($Predecessor) {
            $packArguments.Predecessor = $Predecessor
            $packArguments.PredecessorSha256 = $PredecessorSha256
        }
        $result = & (Join-Path $PSScriptRoot 'build-velopack-release.ps1') @packArguments
        $context | Add-Member -NotePropertyMembers @{
            Artifacts = $result.Artifacts
            BuildManifest = $result.BuildManifest
            UpdateManifest = $result.UpdateManifest
        }
    }

    $context
} finally {
    Pop-Location
}
