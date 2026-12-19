#Requires -Version 7.0
<#
.SYNOPSIS
    Inventories the current Windows profile or guides one private Deifinu RC upgrade test.
.DESCRIPTION
    With no switches this script reads the current SID, Deifinu paths and processes,
    and the registry PATH kind and SHA-256. It makes no changes. The raw PATH stays
    in memory for an exact comparison during a test.

    Copy the complete verified kit to a local folder that the designated disposable
    profile can read. Sign in to that profile and run Inventory first. Execute is
    intended for an interactive, non-elevated PowerShell session. It verifies the kit
    and requires a fresh Deifinu installation before opening the base Setup.

    The user handles Setup, Download and Restart in their normal UI. One run checks
    Delta, Fallback, or Full from a fresh base. The script records package-route and
    installed-file evidence. It offers standard uninstall after verification and can
    move newly created retained settings into the private evidence directory. It
    does not exercise the rest of the installer, concurrency or recovery matrix.
.EXAMPLE
    pwsh -NoProfile -File ./test-upgrade.ps1
.EXAMPLE
    pwsh -NoProfile -File ./test-upgrade.ps1 -Execute -Scenario Delta -KitRoot .
.EXAMPLE
    pwsh -NoProfile -File ./test-upgrade.ps1 -Execute -Scenario Fallback -KitRoot .
#>
[CmdletBinding(DefaultParameterSetName = 'Inventory')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Run')][switch]$Execute,
    [Parameter(Mandatory, ParameterSetName = 'Run')][ValidateSet('Delta', 'Fallback', 'Full')][string]$Scenario,
    [Parameter(ParameterSetName = 'Run')][string]$KitRoot = $PSScriptRoot,
    [Parameter(ParameterSetName = 'Run')][string]$EvidenceRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (!$IsWindows) { throw 'Upgrade acceptance requires Windows.' }

function Find-Item([string]$Path) {
    try { Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
    catch [System.Management.Automation.ItemNotFoundException] { return }
}

function Get-PlainPath([string]$Path, [switch]$MustExist, [switch]$File) {
    $full = [IO.Path]::GetFullPath($Path)
    if ($full -notmatch '^[A-Za-z]:\\') { throw "Expected a local drive path: '$Path'." }
    for ($cursor = $full; $cursor; $cursor = [IO.Path]::GetDirectoryName($cursor)) {
        $item = Find-Item $cursor
        if (!$item) {
            if ($MustExist -and $cursor -eq $full) { throw "Required path is absent: '$full'." }
            continue
        }
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ($cursor -eq $full -and $File -and $item -isnot [IO.FileInfo]) -or
            (($cursor -ne $full -or !$File) -and $item -isnot [IO.DirectoryInfo])) {
            throw "Unexpected type or linked path: '$cursor'."
        }
    }
    $full
}

function Test-Within([string]$Root, [string]$Path) {
    $prefix = [IO.Path]::TrimEndingDirectorySeparator($Root) + [IO.Path]::DirectorySeparatorChar
    $Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

function Get-ChildPath([string]$Root, [string]$Relative) {
    if ([string]::IsNullOrWhiteSpace($Relative) -or $Relative -match '(^|/)(?:\.{1,2}|)(?:/|$)|[<>:"\\|?*\p{Cc}\p{Cf}]|[ .](?:/|$)' -or
        $Relative -match '(?i)(?:^|/)(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[./]|$)') {
        throw "Unsafe relative file or folder name: '$Relative'."
    }
    $path = [IO.Path]::GetFullPath((Join-Path $Root $Relative))
    if (!(Test-Within $Root $path)) { throw "Relative path escaped its root: '$Relative'." }
    $path
}

function Get-Hash([string]$Path) {
    $stream = [IO.File]::OpenRead((Get-PlainPath $Path -MustExist -File))
    try { [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant() }
    finally { $stream.Dispose() }
}

function Assert-File([string]$Path, $Size, [string]$Sha256) {
    $plain = Get-PlainPath $Path -MustExist -File
    if ($Size -isnot [long] -or $Size -lt 0 -or $Sha256 -notmatch '\A[a-f0-9]{64}\z' -or
        (Get-Item -LiteralPath $plain).Length -ne $Size -or (Get-Hash $plain) -ine $Sha256) {
        throw "Size or SHA-256 mismatch: '$plain'."
    }
}

function Get-UserPath {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    try {
        if ($null -eq $key -or 'Path' -notin $key.GetValueNames()) {
            return @{ Kind = 'Absent'; Raw = $null; Sha256 = $null }
        }
        $kind = $key.GetValueKind('Path').ToString()
        $raw = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($kind -notin 'String', 'ExpandString' -or $raw -isnot [string]) {
            throw "HKCU Environment PATH is not a supported string: '$kind'."
        }
        $bytes = [Text.Encoding]::Unicode.GetBytes($raw)
        return @{ Kind = $kind; Raw = $raw; Sha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() }
    } finally { if ($null -ne $key) { $key.Dispose() } }
}

function Get-PathEvidence($State) {
    @{ kind = $State.Kind; sha256 = $State.Sha256 }
}

function Test-SamePath($First, $Second) {
    $First.Kind -ceq $Second.Kind -and [string]::Equals($First.Raw, $Second.Raw, [StringComparison]::Ordinal)
}

function Get-SetupPathChange($Before, $After, [string]$CliDirectory) {
    if (Test-SamePath $Before $After) { return 'Unchanged' }
    $kind = if ($Before.Kind -ceq 'Absent') { 'ExpandString' } else { $Before.Kind }
    $prefix = if ([string]::IsNullOrEmpty($Before.Raw)) { '' } else { $Before.Raw + ';' }
    if ($After.Kind -cne $kind -or $null -eq $After.Raw -or
        !$After.Raw.StartsWith($prefix, [StringComparison]::Ordinal) -or
        ![string]::Equals($After.Raw.Substring($prefix.Length), $CliDirectory, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Setup changed PATH beyond appending the installed CLI directory.'
    }
    'Installed CLI directory appended'
}

function Read-Version([string]$Install) {
    if (!(Find-Item $Install)) { return }
    $current = Join-Path $Install 'current'
    $null = Get-PlainPath (Join-Path $Install 'Update.exe') -MustExist -File
    $null = Get-PlainPath (Join-Path $current 'Deifinu.exe') -MustExist -File
    $manifestPath = Get-PlainPath (Join-Path $current 'sq.version') -MustExist -File
    $settings = [Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver = $null
    $settings.MaxCharactersInDocument = 1MB
    $reader = [Xml.XmlReader]::Create($manifestPath, $settings)
    try { $manifest = [Xml.Linq.XDocument]::Load($reader) }
    finally { $reader.Dispose() }
    $ns = [Xml.Linq.XNamespace]::Get('http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd')
    if ($manifest.Root.Name -ne ($ns + 'package')) { throw 'Unexpected installation package manifest.' }
    $metadata = @($manifest.Root.Elements($ns + 'metadata'))
    if ($metadata.Count -ne 1) { throw 'Missing or duplicate installation package metadata.' }
    $entry = $metadata[0]
    $fields = @{}
    foreach ($name in 'id', 'mainExe', 'rid', 'channel', 'version') {
        $values = @($entry.Elements($ns + $name))
        if ($values.Count -ne 1) { throw "Missing or ambiguous installation manifest field: '$name'." }
        $fields[$name] = $values[0].Value.Trim()
    }
    if ($fields.id -cne 'DeifinuDesktop' -or $fields.mainExe -cne 'Deifinu.exe' -or
        $fields.rid -cne 'win-x64' -or $fields.version -cnotmatch '\A\d+\.\d+\.\d+(?:-rc\.\d+)?\z' -or
        $fields.channel -cne $(if ($fields.version.Contains('-')) { 'beta' } else { 'stable' })) {
        throw 'Installation package identity is not a recognized Deifinu build.'
    }
    $fields.version
}

function Get-RelatedProcess([string]$Install) {
    foreach ($process in @(Get-Process -Name 'Deifinu', 'Deifinu.Worker', 'Deifinu.Worker.Dev', 'deifinu-cli', 'Update' -ErrorAction SilentlyContinue)) {
        try { $image = $process.Path } catch { $image = $null }
        if ($process.ProcessName -ieq 'Update' -and $image -and !(Test-Within $Install $image)) { continue }
        [pscustomobject]@{
            name = $process.ProcessName
            id = $process.Id
            path = $image
            status = $(if ($image) { 'Active' } else { 'Image path unavailable' })
        }
    }
}

function Assert-NoRelatedProcess([string]$Install) {
    if (@(Get-RelatedProcess $Install).Count) {
        throw 'A Deifinu process or ambiguous updater is still active. Close it normally and inventory the profile again.'
    }
}

function Assert-OwnedBy([string]$Path, [string]$Sid) {
    $owner = (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier])
    if ($owner.Value -ne $Sid) { throw "Path ownership does not match the test profile: '$Path'." }
}

function Read-InstallInventory([string]$Install, $Inventory, [string]$Version) {
    if ((Read-Version $Install) -cne $Version) { throw "Expected installed version '$Version'." }
    if ($Inventory.schemaVersion -ne 1 -or $Inventory.version -cne $Version -or !$Inventory.files.Count) {
        throw 'The target distribution inventory does not identify this version.'
    }
    $current = Join-Path $Install 'current'
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($record in $Inventory.files) {
        if (!$seen.Add($record.path)) { throw 'Duplicate path in the installed distribution inventory.' }
        Assert-File (Get-ChildPath $current $record.path) $record.size $record.sha256
    }
    $seen.Count
}

function Read-Kit([string]$Root, [string]$RunScenario, [string]$Sid) {
    $manifestPath = Get-PlainPath (Join-Path $Root 'acceptance-kit.json') -File -MustExist
    $kit = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
    if ($kit.schemaVersion -ne 1 -or $kit.expectedSid -cne $Sid) {
        throw 'Kit schema or Windows SID does not match. Run the verified kit under its designated test profile.'
    }
    $versionPattern = '\A(?<prefix>\d+\.\d+\.\d+)-rc\.(?<sequence>0|[1-9]\d*)\z'
    $base = [regex]::Match($kit.baseVersion, $versionPattern)
    $target = [regex]::Match($kit.targetVersion, $versionPattern)
    if (!$base.Success -or !$target.Success -or $base.Groups['prefix'].Value -cne $target.Groups['prefix'].Value -or
        ([long]$target.Groups['sequence'].Value - [long]$base.Groups['sequence'].Value) -ne 1 -or
        $kit.fullName -cne "DeifinuDesktop-$($kit.targetVersion)-beta-full.nupkg" -or
        $kit.targetPayloadSha256 -notmatch '\A[a-f0-9]{64}\z') { throw 'Kit candidate identities are inconsistent.' }

    $files = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($record in $kit.files) {
        if (!$files.TryAdd($record.path, $record)) { throw 'Duplicate kit input path.' }
        Assert-File (Get-ChildPath $Root $record.path) $record.size $record.sha256
    }
    foreach ($required in $kit.setup, $kit.inventory, $kit.digestScript) {
        if (!$files.ContainsKey($required)) { throw "An input is missing from the kit checksums: '$required'." }
    }
    if ([IO.Path]::GetExtension($kit.setup) -ine '.exe' -or [IO.Path]::GetExtension($kit.digestScript) -ine '.ps1') {
        throw 'Setup or the canonical digest helper has an unexpected file type.'
    }

    $feed = Get-PlainPath (Get-ChildPath $Root $kit.scenarios[$RunScenario]) -MustExist
    $index = Get-PlainPath (Join-Path $feed 'releases.beta.json') -File -MustExist
    $companionPath = Get-PlainPath (Join-Path $feed 'deifinu-updates.beta.json') -File -MustExist
    $companion = Get-Content -LiteralPath $companionPath -Raw | ConvertFrom-Json -AsHashtable
    if ($companion.schemaVersion -ne 1 -or $companion.packageId -cne 'DeifinuDesktop' -or $companion.channel -cne 'beta' -or
        $companion.runtimeIdentifier -cne 'win-x64' -or $companion.indexSha256 -ine (Get-Hash $index)) {
        throw 'Kit feed identity or index checksum mismatch.'
    }
    $assets = (Get-Content -LiteralPath $index -Raw | ConvertFrom-Json -AsHashtable).Assets
    $expectedTypes = if ($RunScenario -eq 'Full') { @('Full') } else { @('Full', 'Delta') }
    if (Compare-Object @($assets.Type | Sort-Object) @($expectedTypes | Sort-Object)) { throw 'Unexpected package types in the kit feed.' }
    $expectedNames = @('releases.beta.json', 'deifinu-updates.beta.json') + @($assets.FileName)
    if (Compare-Object @((Get-ChildItem -LiteralPath $feed -Force).Name | Sort-Object) @($expectedNames | Sort-Object)) {
        throw 'The scenario feed contains extra or missing files.'
    }
    foreach ($name in $expectedNames) {
        $file = Get-PlainPath (Get-ChildPath $feed $name) -File -MustExist
        $relative = [IO.Path]::GetRelativePath($Root, $file).Replace('\', '/')
        if (!$files.ContainsKey($relative)) { throw "A feed file is missing from the kit checksums: '$relative'." }
    }
    foreach ($asset in $assets) {
        if ($asset.PackageId -cne 'DeifinuDesktop' -or $asset.Version -cne $kit.targetVersion -or
            $asset.FileName -cne "DeifinuDesktop-$($kit.targetVersion)-beta-$($asset.Type.ToLowerInvariant()).nupkg") {
            throw 'Unexpected package identity in the scenario feed.'
        }
        $assetPath = Join-Path $feed $asset.FileName
        if ($asset.Type -ceq 'Full') {
            if ($asset.SHA256 -ine $kit.fullSha256 -or $asset.Size -ne $kit.fullSize) {
                throw 'Expected full package does not match the feed.'
            }
            Assert-File $assetPath $kit.fullSize $kit.fullSha256
        } elseif ($asset.DeifinuDelta.BaseVersion -cne $kit.baseVersion -or
            $asset.DeifinuDelta.TargetPayloadSha256 -ine $kit.targetPayloadSha256) {
            throw 'Delta base or target payload does not match the kit.'
        } elseif ($RunScenario -eq 'Fallback') {
            if ((Get-Item -LiteralPath $assetPath).Length -ne $asset.Size -or (Get-Hash $assetPath) -ieq $asset.SHA256) {
                throw 'Fallback fixture must carry deliberately corrupted, same-size delta bytes.'
            }
        } else {
            Assert-File $assetPath $asset.Size $asset.SHA256
        }
    }
    @{ Data = $kit; Files = $files; Feed = $feed; ManifestSha256 = Get-Hash $manifestPath }
}

function Confirm-Step([string]$Message, [string]$Token) {
    if ((Read-Host "$Message Type $Token to continue") -cne $Token) {
        throw 'Stopped at the user action boundary.'
    }
}

function Write-Evidence([string]$Directory, [string]$Name, $Content) {
    $path = Get-ChildPath $Directory $Name
    $data = [Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-Json -InputObject $Content -Depth 14))
    $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try { $stream.Write($data) } finally { $stream.Dispose() }
}

function Assert-PlainTree([string]$Path) {
    $queue = [Collections.Generic.Queue[string]]::new()
    $queue.Enqueue((Get-PlainPath $Path -MustExist))
    while ($queue.Count) {
        foreach ($item in Get-ChildItem -LiteralPath $queue.Dequeue() -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked setting prevents quarantine: '$($item.FullName)'." }
            if ($item.PSIsContainer) { $queue.Enqueue($item.FullName) }
        }
    }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$local = Get-PlainPath ([Environment]::GetFolderPath('LocalApplicationData')) -MustExist
$roaming = Get-PlainPath ([Environment]::GetFolderPath('ApplicationData')) -MustExist
$profile = Get-PlainPath ([Environment]::GetFolderPath('UserProfile')) -MustExist
$roots = [ordered]@{
    Install = Join-Path $local 'DeifinuDesktop'
    Legacy = Join-Path $local 'Deifinu'
    Development = Join-Path $local 'Deifinu.Dev'
    Settings = Join-Path $roaming 'Deifinu'
}

if (!$Execute) {
    $inventoryRoots = [ordered]@{}
    foreach ($entry in $roots.GetEnumerator()) {
        try {
            $null = Get-PlainPath $entry.Value
            $item = Find-Item $entry.Value
            $owner = if ($item) { (Get-Acl -LiteralPath $entry.Value).GetOwner([Security.Principal.SecurityIdentifier]).Value }
            $inventoryRoots[$entry.Key] = @{ path = $entry.Value; status = $(if ($item) { 'Present' } else { 'Absent' }); ownerSid = $owner }
        } catch { $inventoryRoots[$entry.Key] = @{ path = $entry.Value; status = 'Blocked'; reason = $_.Exception.Message } }
    }
    $version = $null
    try { if ($inventoryRoots.Install.status -ceq 'Present') { $version = Read-Version $roots.Install } }
    catch { $inventoryRoots.Install.status = 'Unverified'; $inventoryRoots.Install.reason = $_.Exception.Message }
    $pathJournal = 'Absent'
    if ($inventoryRoots.Settings.status -ceq 'Present') {
        try {
            $journalPath = Get-PlainPath (Join-Path $roots.Settings 'cli-path-ownership.json') -File
            if (Find-Item $journalPath) { $pathJournal = 'Present' }
        } catch { $pathJournal = 'Unverified' }
    } elseif ($inventoryRoots.Settings.status -ceq 'Blocked') { $pathJournal = 'Unverified' }
    ConvertTo-Json -Depth 8 -InputObject ([ordered]@{
        mode = 'Inventory'; account = $identity.Name; sid = $sid; session = (Get-Process -Id $PID).SessionId
        roots = $inventoryRoots; installedVersion = $version
        pathOwnershipJournal = $pathJournal
        userPath = Get-PathEvidence (Get-UserPath); processes = @(Get-RelatedProcess $roots.Install)
    })
    return
}

$kitDirectory = Get-PlainPath $KitRoot -MustExist
$verified = Read-Kit $kitDirectory $Scenario $sid
$kit = $verified.Data
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (![Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0 -or
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run -Execute interactively in a standard, non-elevated test-profile session.'
}
foreach ($path in $roots.Values) {
    $null = Get-PlainPath $path
    if (Find-Item $path) { throw "Existing Deifinu state requires owner review before a fresh test: '$path'. No state was changed." }
}
Assert-NoRelatedProcess $roots.Install
$baseline = Get-UserPath
$evidence = Get-PlainPath $(if ($EvidenceRoot) { $EvidenceRoot } else { Join-Path $profile 'DeifinuUpgradeEvidence' })
if (!(Test-Within $profile $evidence)) { throw 'Use an evidence folder inside this Windows profile.' }
foreach ($path in $roots.Values) {
    if ($evidence -ieq $path -or (Test-Within $path $evidence)) { throw 'Place evidence outside Deifinu application and settings roots.' }
}
$runName = "{0}-{1}-{2}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $Scenario, ([guid]::NewGuid().ToString('N').Substring(0, 8))
$runDirectory = Get-PlainPath (Join-Path $evidence $runName)
if (Find-Item $runDirectory) { throw 'Evidence run directory already exists.' }
$null = [IO.Directory]::CreateDirectory($runDirectory)
$null = Get-PlainPath $runDirectory -MustExist
$setup = Get-ChildPath $kitDirectory $kit.setup
$inventoryPath = Get-ChildPath $kitDirectory $kit.inventory
$digestScript = Get-ChildPath $kitDirectory $kit.digestScript
$receipt = [ordered]@{
    scenario = $Scenario; account = $identity.Name; sid = $sid
    baseVersion = $kit.baseVersion; targetVersion = $kit.targetVersion; kitManifestSha256 = $verified.ManifestSha256
    setupSha256 = $verified.Files[$kit.setup].sha256; feedIndexSha256 = Get-Hash (Join-Path $verified.Feed 'releases.beta.json')
    baselineUserPath = Get-PathEvidence $baseline; originalRoots = 'All known Deifinu roots were absent'; roots = $roots
}
$result = [ordered]@{ status = 'Started' }
Write-Evidence $runDirectory 'baseline.json' $receipt
Write-Host "Private evidence: $runDirectory"

try {
    Write-Host "Base Setup: $setup"
    Confirm-Step 'Open the verified base installer and handle the normal Windows prompts.' 'INSTALL'
    $setupRecord = $verified.Files[$kit.setup]
    Assert-File $setup $setupRecord.size $setupRecord.sha256
    foreach ($path in $roots.Values) {
        if (Find-Item $path) { throw "Deifinu state appeared after preflight: '$path'." }
    }
    Assert-NoRelatedProcess $roots.Install
    if (!(Test-SamePath $baseline (Get-UserPath))) { throw 'User PATH changed after preflight.' }
    $installer = Start-Process -FilePath $setup -WorkingDirectory (Split-Path -LiteralPath $setup) -PassThru
    try {
        $result.setupProcessId = $installer.Id
        if (!$installer.WaitForExit(600000)) { throw 'Setup did not exit within ten minutes. Complete or cancel it normally.' }
        $result.setupExitCode = $installer.ExitCode
        if ($installer.ExitCode -ne 0) { throw "Setup exited with code $($installer.ExitCode)." }
    } finally { $installer.Dispose() }
    if ((Read-Version $roots.Install) -cne $kit.baseVersion) { throw 'Setup did not leave the expected base installed.' }
    Assert-OwnedBy $roots.Install $sid
    if ((Find-Item $roots.Legacy) -or (Find-Item $roots.Development)) { throw 'An unexpected legacy or development root appeared.' }
    $result.baseInstalledVersion = $kit.baseVersion
    $installedPath = Get-UserPath
    $result.installedUserPath = Get-PathEvidence $installedPath
    $result.setupPathChange = Get-SetupPathChange $baseline $installedPath (Join-Path $roots.Install 'current')

    $packages = Get-PlainPath (Join-Path $roots.Install 'packages') -MustExist
    $fullPath = Get-ChildPath $packages "DeifinuDownloads/$($kit.fullSha256.ToUpperInvariant())/$($kit.fullName)"
    $deltaPath = Get-ChildPath $packages "DeifinuDeltaDownloads/$($kit.targetPayloadSha256.ToUpperInvariant())/$($kit.fullName)"
    foreach ($path in $fullPath, $deltaPath) {
        $null = Get-PlainPath $path -File
        if (Find-Item $path) { throw "Target package already existed before Download: '$path'." }
    }
    $watcher = [IO.FileSystemWatcher]::new($packages, 'delta.nupkg')
    $watcher.IncludeSubdirectories = $true
    $watcher.NotifyFilter = [IO.NotifyFilters]::FileName
    $createdId = "$runName-delta-created"
    $errorId = "$runName-delta-error"
    try {
        $null = Register-ObjectEvent -InputObject $watcher -EventName Created -SourceIdentifier $createdId
        $null = Register-ObjectEvent -InputObject $watcher -EventName Error -SourceIdentifier $errorId
        $watcher.EnableRaisingEvents = $true
    Write-Host "In Deifinu's About and updates window choose Trusted folder or network share and use: $($verified.Feed)"
        Write-Host 'Enable Include prereleases, choose Check now, then Download. Leave Restart to update untouched.'
        Confirm-Step 'Wait until Deifinu reports the package ready.' 'DOWNLOADED'
        $expectedScratch = (Split-Path -LiteralPath $deltaPath) + [IO.Path]::DirectorySeparatorChar
        $deltaEvents = @(Get-Event -SourceIdentifier $createdId -ErrorAction SilentlyContinue | Where-Object {
            $_.SourceEventArgs.FullPath.StartsWith($expectedScratch, [StringComparison]::OrdinalIgnoreCase) -and
            $_.SourceEventArgs.FullPath.Substring($expectedScratch.Length) -match '^[a-f0-9]{32}\.patch[\\/]delta\.nupkg$'
        })
        $result.deltaAttemptObserved = $deltaEvents.Count -gt 0
        $result.deltaAttempts = @($deltaEvents | ForEach-Object {
            @{ observedAt = $_.TimeGenerated; stagedPath = $_.SourceEventArgs.FullPath }
        })
        $result.deltaWatcherError = @(Get-Event -SourceIdentifier $errorId -ErrorAction SilentlyContinue).Count -gt 0
    } finally {
        $watcher.EnableRaisingEvents = $false
        foreach ($eventId in $createdId, $errorId) {
            Unregister-Event -SourceIdentifier $eventId -ErrorAction SilentlyContinue
            Remove-Event -SourceIdentifier $eventId -ErrorAction SilentlyContinue
        }
        $watcher.Dispose()
    }

    if ((Read-Version $roots.Install) -cne $kit.baseVersion) { throw 'The base version changed before the explicit Restart step.' }
    $result.versionBeforeRestart = $kit.baseVersion
    if ($Scenario -eq 'Delta') {
        if (Find-Item $fullPath) { throw 'A full download appeared during the delta scenario.' }
        $plainDelta = Get-PlainPath $deltaPath -File -MustExist
        $digestRecord = $verified.Files[$kit.digestScript]
        Assert-File $digestScript $digestRecord.size $digestRecord.sha256
        . $digestScript
        $payload = Get-CanonicalPackagePayloadDigest $plainDelta
        if ($payload.Sha256 -ine $kit.targetPayloadSha256) { throw 'Reconstructed package payload SHA-256 mismatch.' }
        $result.download = @{ route = 'Delta'; rawSha256 = Get-Hash $plainDelta; payloadSha256 = $payload.Sha256; entries = $payload.EntryCount }
    } else {
        $null = Get-PlainPath $deltaPath -File
        if (Find-Item $deltaPath) { throw 'A reconstructed package appeared during a full-package scenario.' }
        if ($Scenario -eq 'Full' -and $result.deltaAttemptObserved) { throw 'A delta attempt appeared during the full-only scenario.' }
        Assert-File $fullPath $kit.fullSize $kit.fullSha256
        $result.download = @{ route = $(if ($Scenario -eq 'Full') { 'Full' } elseif ($result.deltaAttemptObserved) { 'Fallback' } else { 'Full; delta attempt inconclusive' }); rawSha256 = $kit.fullSha256 }
    }
    Write-Evidence $runDirectory 'before-restart.json' $result

    Confirm-Step 'In Deifinu choose Restart to update. Wait for it to reopen before continuing.' 'RESTARTED'
    $inventoryRecord = $verified.Files[$kit.inventory]
    Assert-File $inventoryPath $inventoryRecord.size $inventoryRecord.sha256
    $inventory = Get-Content -LiteralPath $inventoryPath -Raw | ConvertFrom-Json -AsHashtable
    $result.verifiedInstalledFiles = Read-InstallInventory $roots.Install $inventory $kit.targetVersion
    $result.versionAfterRestart = $kit.targetVersion
    $updatedPath = Get-UserPath
    $result.finalUserPath = Get-PathEvidence $updatedPath
    if (!(Test-SamePath $installedPath $updatedPath)) { throw 'The RC upgrade changed the installed user PATH.' }
    $result.status = if ($Scenario -eq 'Fallback' -and !$result.deltaAttemptObserved) { 'Inconclusive' } else { 'Passed' }
    Write-Host "Upgrade result: $($result.status). Route: $($result.download.route)."

    $choice = Read-Host 'To reset this test profile, type UNINSTALL for instructions. Press Enter to retain the installation'
    if ($choice -ceq 'UNINSTALL') {
        Write-Host 'Close Deifinu and uninstall only the test installation through Windows Settings > Apps > Installed apps.'
        Confirm-Step 'Confirm Windows finished uninstalling Deifinu.' 'UNINSTALLED'
        # Velopack removes the installation directory after it closes the completion dialog.
        $uninstallWait = [Diagnostics.Stopwatch]::StartNew()
        while ((Find-Item $roots.Install) -and $uninstallWait.Elapsed -lt [TimeSpan]::FromSeconds(15)) {
            Start-Sleep -Milliseconds 500
        }
        Assert-NoRelatedProcess $roots.Install
        $after = Get-UserPath
        $result.uninstalledUserPath = Get-PathEvidence $after
        $result.userPathRestoredExactly = Test-SamePath $baseline $after
        if (Find-Item $roots.Install) { throw 'Windows uninstall left an installation root. Review the evidence before resetting this profile.' }
        if (!$result.userPathRestoredExactly) { throw 'User PATH differs from the baseline after uninstall. Keep the evidence for review.' }
        if (Find-Item $roots.Settings) {
            Assert-OwnedBy $roots.Settings $sid
            Assert-PlainTree $roots.Settings
            $destination = Get-ChildPath $runDirectory 'retained-settings'
            if (Find-Item $destination) { throw 'Settings quarantine already exists.' }
            if ([IO.Path]::GetPathRoot($roots.Settings) -ine [IO.Path]::GetPathRoot($destination)) {
                throw 'Settings quarantine must stay on the same local volume.'
            }
            [IO.Directory]::Move($roots.Settings, $destination)
            $result.settingsQuarantine = $destination
        }
        $result.cleaned = $true
    } else {
        $result.cleaned = $false
    }
} catch {
    $result.status = 'Stopped'
    $result.error = $_.Exception.Message
    Write-Host "Test state is available for inspection. Keep the evidence at $runDirectory."
    Write-Host 'If Setup ran, review the installation and result.json before resetting this profile or attempting another scenario.'
    throw
} finally {
    Write-Evidence $runDirectory 'result.json' $result
}
