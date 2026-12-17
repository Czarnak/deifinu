[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]*/(?=[A-Za-z0-9_.-]*[A-Za-z0-9_-])[A-Za-z0-9_.-]+\z')][string]$Repo,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][ValidateSet('beta')][string]$Channel,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Invoke-GitHubReleaseGet {
    param([string]$Path, [string]$Accept, [long]$MaximumBytes, [string]$Destination)

    $uri = [Uri]::new('https://api.github.com' + $Path)
    $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromMinutes(3))
    try {
        for ($hop = 0; $hop -le 3; $hop++) {
            $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, $uri)
            try {
                $request.Headers.Accept.ParseAdd($Accept)
                $request.Headers.UserAgent.ParseAdd('Deifinu-Release')
                if ($hop -eq 0) {
                    $request.Headers.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $token)
                    $request.Headers.Add('X-GitHub-Api-Version', '2022-11-28')
                }
                try { $response = $http.Send($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $deadline.Token) }
                catch { throw 'GitHub release request failed before a response was received.' }
            } finally { $request.Dispose() }

            try {
                $status = [int]$response.StatusCode
                if ($status -in 301, 302, 303, 307, 308) {
                    $next = $response.Headers.Location
                    if ($Accept -cne 'application/octet-stream' -or $null -eq $next -or
                        -not $next.IsAbsoluteUri -or $next.Scheme -cne 'https' -or -not $next.IsDefaultPort -or
                        $next.UserInfo -or $next.Host -cnotin @('release-assets.githubusercontent.com', 'objects.githubusercontent.com',
                            'github-production-release-asset-2e65be.s3.amazonaws.com')) {
                        throw 'GitHub returned an unexpected release asset redirect.'
                    }
                    $uri = $next
                    continue
                }
                if ($status -ne 200) { throw "GitHub release request returned HTTP $status." }
                if ($response.Content.Headers.ContentLength -gt $MaximumBytes) {
                    throw 'GitHub release response exceeds its expected length.'
                }

                $output = if ($Destination) { [IO.File]::Open($Destination, [IO.FileMode]::CreateNew) } else { [IO.MemoryStream]::new() }
                try {
                    $stream = $response.Content.ReadAsStream($deadline.Token)
                    try {
                        $buffer = [byte[]]::new(65536)
                        while (($count = $stream.ReadAsync($buffer, 0, $buffer.Length, $deadline.Token).GetAwaiter().GetResult()) -gt 0) {
                            if ($output.Length + $count -gt $MaximumBytes) { throw 'GitHub release response exceeds its expected length.' }
                            $output.Write($buffer, 0, $count)
                        }
                        if (-not $Destination) { return ,$output.ToArray() }
                        return
                    } finally { $stream.Dispose() }
                } finally { $output.Dispose() }
            } finally { $response.Dispose() }
        }
        throw 'GitHub release asset redirect limit exceeded.'
    } finally { $deadline.Dispose() }
}

function Confirm-UniqueJsonProperties([Text.Json.JsonElement]$Element) {
    if ($Element.ValueKind -eq [Text.Json.JsonValueKind]::Object) {
        $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($property in $Element.EnumerateObject()) {
            if (-not $names.Add($property.Name)) { throw 'Release data contains duplicate JSON properties.' }
            Confirm-UniqueJsonProperties $property.Value
        }
    } elseif ($Element.ValueKind -eq [Text.Json.JsonValueKind]::Array) {
        foreach ($item in $Element.EnumerateArray()) { Confirm-UniqueJsonProperties $item }
    }
}

function Get-ReleaseJson([byte[]]$Bytes) {
    try {
        $text = [Text.UTF8Encoding]::new($false, $true).GetString($Bytes)
        $document = [Text.Json.JsonDocument]::Parse($text)
    } catch { throw 'Release data contains invalid UTF-8 or JSON.' }
    try { Confirm-UniqueJsonProperties $document.RootElement }
    finally { $document.Dispose() }
    return ,($text | ConvertFrom-Json -AsHashtable -NoEnumerate)
}

function Test-ReleaseStrings([Collections.IDictionary]$Object, [string[]]$Names) {
    foreach ($name in $Names) { if ($Object[$name] -isnot [string]) { return $false } }
    return $true
}

function Get-ReleasePages([scriptblock]$Get, [string]$Path) {
    $ids = [Collections.Generic.HashSet[long]]::new()
    for ($page = 1; ; $page++) {
        $entries = Get-ReleaseJson (& $Get "$Path`?per_page=100&page=$page" 'application/vnd.github+json' 16MB '')
        if ($entries -isnot [array] -or $entries.Count -gt 100) { throw 'GitHub returned an invalid release listing.' }
        foreach ($entry in $entries) {
            if ($entry -isnot [Collections.IDictionary] -or $entry['id'] -isnot [long] -or $entry['id'] -le 0 -or
                -not $ids.Add($entry['id'])) { throw 'GitHub returned a missing or duplicate release or asset ID.' }
            $entry
        }
        if ($entries.Count -lt 100) { return }
    }
}

function Get-ExpectedReleaseAsset($Assets, [string]$Name) {
    $asset = $Assets[$Name]
    if (-not $asset -or $asset['name'] -cne $Name -or $asset['state'] -isnot [string] -or $asset['state'] -cne 'uploaded' -or
        $asset['size'] -isnot [long] -or $asset['size'] -le 0 -or
        ($null -ne $asset['digest'] -and ($asset['digest'] -isnot [string] -or $asset['digest'] -cnotmatch '\Asha256:[0-9a-fA-F]{64}\z'))) {
        throw "The predecessor release is missing a complete asset named '$Name'."
    }
    return $asset
}

function Confirm-GitHubDigest($Asset, [string]$Sha256) {
    if ($Asset['digest'] -and $Asset['digest'] -ine "sha256:$Sha256") {
        throw "The GitHub digest does not match '$($Asset['name'])'."
    }
}

function Read-ReleaseAsset([scriptblock]$Get, [string]$RepoPath, $Asset, [long]$MaximumBytes) {
    if ($Asset['size'] -gt $MaximumBytes) { throw "Predecessor metadata '$($Asset['name'])' is oversized." }
    $bytes = & $Get "$RepoPath/releases/assets/$($Asset['id'])" 'application/octet-stream' $Asset['size'] ''
    if ($bytes -isnot [byte[]] -or $bytes.Length -ne $Asset['size']) { throw "GitHub size does not match '$($Asset['name'])'." }
    Confirm-GitHubDigest $Asset ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)))
    return ,$bytes
}

function Read-PredecessorChecksums([byte[]]$Bytes) {
    $checksums = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
    $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in ([Text.Encoding]::ASCII.GetString($Bytes).TrimEnd("`n", "`r") -split '\r?\n')) {
        if ($line -cnotmatch '\A(?<hash>[0-9A-Fa-f]{64}) [ *](?<name>[A-Za-z0-9][A-Za-z0-9._-]*)\z' -or
            -not $names.Add($Matches.name)) { throw 'The predecessor checksum list has an invalid or duplicate entry.' }
        $checksums.Add($Matches.name, $Matches.hash)
    }
    return ,$checksums
}

function Read-PredecessorRelease([scriptblock]$Get, [string]$RepoPath, $Release, [string]$Channel) {
    $releaseId = $Release.Id
    $priorVersion = $Release.Version.ToString()
    $fullName = "DeifinuDesktop-$priorVersion-$Channel-full.nupkg"
    $manifestName = "deifinu-updates.$Channel.json"
    $indexName = "releases.$Channel.json"
    $assets = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($asset in Get-ReleasePages $Get "$RepoPath/releases/$releaseId/assets") {
        if ($asset['name'] -isnot [string] -or [string]::IsNullOrWhiteSpace($asset['name']) -or
            -not $assets.TryAdd($asset['name'], $asset)) { throw "Release $releaseId has an invalid or duplicate asset name." }
    }
    if ($assets.Count -gt 0 -and -not $assets.ContainsKey($manifestName) -and -not $assets.ContainsKey($indexName) -and
        -not ($assets.Keys -match '(?i)^DeifinuDesktop-')) { return }
    if (-not $Release.Prerelease) { throw "Release $releaseId is not recorded as a prerelease." }

    $manifestAsset = Get-ExpectedReleaseAsset $assets $manifestName
    $manifestBytes = Read-ReleaseAsset $Get $RepoPath $manifestAsset 1MB
    $manifest = Get-ReleaseJson $manifestBytes
    if ($manifest -isnot [Collections.IDictionary] -or $manifest['schemaVersion'] -isnot [long] -or
        -not (Test-ReleaseStrings $manifest @('packageId', 'channel', 'runtimeIdentifier', 'indexSha256')) -or
        $manifest['schemaVersion'] -ne 1 -or $manifest['packageId'] -cne 'DeifinuDesktop' -or
        $manifest['channel'] -cne $Channel -or $manifest['indexSha256'] -cnotmatch '\A[a-fA-F0-9]{64}\z' -or
        $manifest['runtimeIdentifier'] -cnotmatch '\A[a-z0-9]+(?:[.-][a-z0-9]+)*\z') {
        throw "Release $releaseId has invalid update manifest metadata."
    }
    if ($manifest['runtimeIdentifier'] -cne 'win-x64') { return }

    $indexAsset = Get-ExpectedReleaseAsset $assets $indexName
    $indexBytes = Read-ReleaseAsset $Get $RepoPath $indexAsset 1MB
    $indexSha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($indexBytes))
    if ($indexSha256 -ine $manifest['indexSha256']) { throw "Release $releaseId does not bind its exact index bytes." }

    $sumAsset = Get-ExpectedReleaseAsset $assets 'SHA256SUMS.txt'
    $checksums = Read-PredecessorChecksums (Read-ReleaseAsset $Get $RepoPath $sumAsset 1MB)
    $manifestSha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($manifestBytes))
    if ($checksums[$indexName] -ine $indexSha256 -or $checksums[$manifestName] -ine $manifestSha256) {
        throw "Release $releaseId checksum list does not match its update metadata."
    }

    $index = Get-ReleaseJson $indexBytes
    if ($index -isnot [Collections.IDictionary] -or $index['Assets'] -isnot [array] -or $index['Assets'].Count -notin 1, 2) {
        throw "Release $releaseId does not have a release-specific update index."
    }
    $types = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $full = $null
    foreach ($entry in $index['Assets']) {
        if ($entry -isnot [Collections.IDictionary] -or
            -not (Test-ReleaseStrings $entry @('PackageId', 'Version', 'Type', 'FileName', 'SHA256')) -or
            ($null -ne $entry['SHA1'] -and ($entry['SHA1'] -isnot [string] -or $entry['SHA1'] -cnotmatch '\A[0-9A-Fa-f]{40}\z')) -or
            ($null -ne $entry['NotesMarkdown'] -and $entry['NotesMarkdown'] -isnot [string]) -or
            ($null -ne $entry['NotesHTML'] -and $entry['NotesHTML'] -isnot [string]) -or
            $entry['PackageId'] -cne 'DeifinuDesktop' -or
            $entry['Version'] -cne $priorVersion -or $entry['Type'] -cnotin @('Full', 'Delta') -or
            -not $types.Add($entry['Type']) -or $entry['SHA256'] -cnotmatch '\A[0-9A-Fa-f]{64}\z') {
            throw "Release $releaseId has an invalid package entry in its update index."
        }
        $name = "DeifinuDesktop-$priorVersion-$Channel-$($entry['Type'].ToLowerInvariant()).nupkg"
        $asset = Get-ExpectedReleaseAsset $assets $name
        if ($entry['FileName'] -cne $name -or $entry['Size'] -isnot [long] -or $entry['Size'] -ne $asset['size'] -or
            $entry['SHA256'] -ine $checksums[$name]) {
            throw "Release $releaseId index and checksum metadata do not agree for '$name'."
        }
        Confirm-GitHubDigest $asset $entry['SHA256']
        if ($name -ceq $fullName) { $full = [pscustomobject]@{ Asset = $asset; Sha256 = $entry['SHA256']; Version = $priorVersion } }
    }
    if (-not $full) { throw "Release $releaseId does not reference its full package." }
    return $full
}

function Find-VerifiedReleasePredecessor {
    param([scriptblock]$Get, [string]$RepoPath, [string]$Version, [string]$Channel, [string]$OutputDirectory)

    $versionPattern = '(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-rc\.(?:0|[1-9][0-9]*)'
    if ($Version -cnotmatch "\A$versionPattern\z" -or $Channel -cne 'beta') { throw 'Expected a canonical beta release candidate.' }
    $current = [System.Management.Automation.SemanticVersion]::new($Version)
    $older = @(foreach ($release in Get-ReleasePages $Get "$RepoPath/releases") {
        if ($release['tag_name'] -isnot [string] -or $release['prerelease'] -isnot [bool] -or $release['draft'] -isnot [bool]) {
            throw 'GitHub returned invalid release metadata.'
        }
        if ($release['tag_name'] -cnotmatch "\Av($versionPattern)\z") { continue }
        $prior = [System.Management.Automation.SemanticVersion]::new($Matches[1])
        if ($prior -lt $current) { [pscustomobject]@{ Id = $release['id']; Version = $prior; Prerelease = $release['prerelease'] } }
    })

    $selected = $null
    foreach ($rank in ($older | Sort-Object Version -Descending -Unique)) {
        $eligible = @(foreach ($release in ($older | Where-Object Version -EQ $rank.Version)) {
            Read-PredecessorRelease $Get $RepoPath $release $Channel
        })
        if ($eligible.Count -gt 1) { throw "More than one eligible predecessor has version '$($rank.Version)'." }
        if ($eligible.Count -eq 1) { $selected = $eligible[0]; break }
    }
    if (-not $selected) { return [pscustomobject]@{ Package = $null; Sha256 = $null; Version = $null } }

    $parent = [IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($OutputDirectory))
    if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint -or @(Get-ChildItem -LiteralPath $parent.FullName -Force).Count) {
        throw 'The predecessor output must be an empty ordinary directory.'
    }
    $temp = $parent.CreateSubdirectory('.verify-' + [Guid]::NewGuid().ToString('N'))
    $name = $selected.Asset['name']
    $incoming = Join-Path $temp.FullName $name
    try {
        & $Get "$RepoPath/releases/assets/$($selected.Asset['id'])" 'application/octet-stream' $selected.Asset['size'] $incoming
        $file = Get-Item -LiteralPath $incoming
        if ($file.Length -ne $selected.Asset['size']) { throw 'The downloaded predecessor size does not match its release.' }
        $sha256 = (Get-FileHash -LiteralPath $incoming -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($sha256 -ine $selected.Sha256) { throw 'The downloaded predecessor SHA-256 does not match its release.' }
        Confirm-PredecessorPackage $incoming $Version $Channel
        $package = Join-Path $parent.FullName $name
        [IO.File]::Move($incoming, $package)
        return [pscustomobject]@{ Package = $package; Sha256 = $sha256; Version = $selected.Version }
    } finally {
        [IO.File]::Delete($incoming)
        $temp.Delete()
    }
}

$token = $env:GH_TOKEN
if ([string]::IsNullOrWhiteSpace($token)) { throw 'GH_TOKEN is required to read private release drafts.' }
if ($token -cnotmatch '\A[A-Za-z0-9._-]+\z') { throw 'GH_TOKEN has an invalid format.' }
. (Join-Path $PSScriptRoot 'release-package-identity.ps1')
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$handler.UseCookies = $false
$http = [Net.Http.HttpClient]::new($handler)
try {
    $get = {
        param($requestPath, $requestAccept, $requestLimit, $requestDestination)
        Invoke-GitHubReleaseGet $requestPath $requestAccept $requestLimit $requestDestination
    }
    Find-VerifiedReleasePredecessor $get "/repos/$Repo" $Version $Channel $OutputDirectory
} finally { $http.Dispose() }
