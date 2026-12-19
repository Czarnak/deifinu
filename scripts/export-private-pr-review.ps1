#Requires -Version 7
<#
.SYNOPSIS
    Save the authenticated GitHub view of every pull request for private publication review.
.DESCRIPTION
    Makes read-only GitHub REST requests. Writes a new JSON export under ignored priv/ storage
    and reports counts and pagination gaps without printing remote text. A partial export has
    complete=false and exit code 2. Exit code 0 means the requested API listings completed.
    Review the private export locally, along with attachments and linked material. Issue
    discussions, release descriptions, Actions logs and artifacts require separate review.
.PARAMETER Repository
    GitHub.com repository in owner/name form.
.PARAMETER Root
    A directory inside the local Git checkout. Defaults to the checkout containing this script.
#>
[CmdletBinding()]
param(
    [string]$Repository,
    [string]$Root = (Join-Path $PSScriptRoot '..')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-PrReviewToken {
    $value = $env:GH_TOKEN
    if ([string]::IsNullOrWhiteSpace($value) -and (Get-Command gh -CommandType Application -ErrorAction SilentlyContinue)) {
        $value = & gh auth token --hostname github.com 2>$null
        if ($LASTEXITCODE -ne 0) { $value = $null }
    }
    if ($value -isnot [string] -or $value -cnotmatch '\A[A-Za-z0-9._-]+\z') { return $null }
    return $value
}

function New-PrReviewFileName {
    $stamp = [DateTimeOffset]::UtcNow.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)
    return 'pull-requests-' + $stamp + '-' + [Guid]::NewGuid().ToString('N') + '.json'
}

function New-PrReviewOutput([string]$Top, [string]$Name) {
    if ($Name -cnotmatch '\A[a-z0-9][a-z0-9-]*\.json\z') { throw 'invalid-export-name' }
    $topDirectory = Get-Item -LiteralPath $Top -Force
    for ($ancestor = $topDirectory; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
        if ($ancestor -isnot [IO.DirectoryInfo] -or ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'unsafe-directory'
        }
    }

    $relative = 'priv/github-review/' + $Name
    $temporary = 'priv/github-review/.' + $Name + '.tmp'
    foreach ($path in $relative, $temporary) {
        & git -C $Top check-ignore --quiet --no-index -- $path 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'export-not-ignored' }
        $tracked = @(& git -C $Top ls-files --cached -- $path 2>$null)
        if ($LASTEXITCODE -ne 0 -or $tracked.Count -ne 0) { throw 'export-tracked-or-unverifiable' }
    }

    $directory = $topDirectory
    foreach ($part in 'priv', 'github-review') {
        $child = Join-Path $directory.FullName $part
        $directory = Get-Item -LiteralPath $child -Force -ErrorAction SilentlyContinue
        if ($null -eq $directory) { $directory = [IO.Directory]::CreateDirectory($child) }
        if ($directory -isnot [IO.DirectoryInfo] -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'unsafe-directory'
        }
    }
    return @{
        final = Join-Path $Top $relative
        temporary = Join-Path $Top $temporary
        relative = $relative
    }
}

function Get-PrReviewNextPage([Net.Http.HttpResponseMessage]$Response, [int]$Page) {
    $links = $null
    if (-not $Response.Headers.TryGetValues('Link', [ref]$links)) { return $false }
    $hasNext = $false
    foreach ($link in $links) {
        foreach ($part in $link.Split(',')) {
            if ($part -cnotmatch '\A\s*<(?<url>[^>]+)>\s*;\s*rel="(?<relation>[a-z]+)"\s*\z') {
                throw 'invalid-pagination'
            }
            if ($Matches['relation'] -cne 'next') { continue }
            $next = $null
            if ($hasNext -or -not [Uri]::TryCreate($Matches['url'], [UriKind]::Absolute, [ref]$next) -or
                $next.Scheme -cne 'https' -or $next.Host -cne 'api.github.com' -or -not $next.IsDefaultPort -or
                $next.UserInfo -or $next.Fragment) {
                throw 'invalid-pagination'
            }
            $indices = [regex]::Matches($next.Query, '(?:\?|&)page=([0-9]+)(?=&|$)')
            if ($indices.Count -ne 1 -or $indices[0].Groups[1].Value -cne [string]($Page + 1)) {
                throw 'invalid-pagination'
            }
            $hasNext = $true
        }
    }
    return $hasNext
}

function Get-PrReviewPage([Net.Http.HttpClient]$Client, [string]$Token, [string]$Path, [int]$Page) {
    $uri = [Uri]::new('https://api.github.com' + $Path)
    $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, $uri)
    $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(60))
    try {
        $request.Headers.Accept.ParseAdd('application/vnd.github+json')
        $request.Headers.UserAgent.ParseAdd('Deifinu-Private-Review')
        $request.Headers.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $Token)
        $request.Headers.Add('X-GitHub-Api-Version', '2022-11-28')
        try { $response = $Client.Send($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $deadline.Token) }
        catch { return @{ problem = 'request-failed'; httpStatus = $null } }

        try {
            $status = [int]$response.StatusCode
            if ($status -ne 200) { return @{ problem = 'http-error'; httpStatus = $status } }
            try { $more = Get-PrReviewNextPage $response $Page }
            catch { return @{ problem = 'invalid-pagination'; httpStatus = $status } }

            $limit = 32MB
            if ($response.Content.Headers.ContentLength -gt $limit) {
                return @{ problem = 'page-too-large'; httpStatus = $status }
            }
            $buffer = [IO.MemoryStream]::new()
            try {
                $source = $response.Content.ReadAsStream($deadline.Token)
                $bytes = [byte[]]::new(65536)
                while (($length = $source.ReadAsync($bytes, 0, $bytes.Length, $deadline.Token).GetAwaiter().GetResult()) -gt 0) {
                    if ($buffer.Length + $length -gt $limit) {
                        return @{ problem = 'page-too-large'; httpStatus = $status }
                    }
                    $buffer.Write($bytes, 0, $length)
                }
                return @{ bytes = $buffer.ToArray(); more = $more; problem = $null; httpStatus = $status }
            } catch { return @{ problem = 'response-read-failed'; httpStatus = $status } }
            finally { $buffer.Dispose() }
        } finally { $response.Dispose() }
    } finally {
        $request.Dispose()
        $deadline.Dispose()
    }
}

function Get-PrReviewText([Text.Json.JsonElement]$Item, [string]$Field, [switch]$Nullable) {
    $value = $Item.GetProperty($Field)
    if ($Nullable -and $value.ValueKind -eq [Text.Json.JsonValueKind]::Null) { return $null }
    if ($value.ValueKind -ne [Text.Json.JsonValueKind]::String) { throw 'invalid-text' }
    return $value.GetString()
}

function Get-PrReviewNumber([Text.Json.JsonElement]$Item, [string]$Field, [switch]$Optional) {
    $value = [Text.Json.JsonElement]::new()
    if (-not $Item.TryGetProperty($Field, [ref]$value)) {
        if ($Optional) { return $null }
        throw 'missing-number'
    }
    if ($Optional -and $value.ValueKind -eq [Text.Json.JsonValueKind]::Null) { return $null }
    $number = $value.GetInt64()
    if ($number -lt 1) { throw 'invalid-number' }
    return $number
}

function ConvertTo-PrReviewRecord([Text.Json.JsonElement]$Item, [string]$Resource) {
    $user = $Item.GetProperty('user')
    $record = [ordered]@{
        id = Get-PrReviewNumber $Item 'id'
        author = if ($user.ValueKind -ne [Text.Json.JsonValueKind]::Null) { Get-PrReviewText $user 'login' }
        body = Get-PrReviewText $Item 'body' -Nullable
    }
    switch ($Resource) {
        'pullRequests' {
            $record['number'] = Get-PrReviewNumber $Item 'number'
            $record['title'] = Get-PrReviewText $Item 'title'
            $record['mergedAt'] = Get-PrReviewText $Item 'merged_at' -Nullable
            $record['updatedAt'] = Get-PrReviewText $Item 'updated_at'
            $state = Get-PrReviewText $Item 'state'
            if ($state -cnotin @('open', 'closed') -or ($state -ceq 'open' -and $null -ne $record['mergedAt'])) {
                throw 'invalid-pr-state'
            }
            $record['state'] = if ($null -ne $record['mergedAt']) { 'merged' } else { $state }
        }
        'discussionComments' {
            $record['createdAt'] = Get-PrReviewText $Item 'created_at'
            $record['updatedAt'] = Get-PrReviewText $Item 'updated_at'
        }
        'reviews' {
            $record['state'] = Get-PrReviewText $Item 'state'
        }
        'inlineComments' {
            $record['path'] = Get-PrReviewText $Item 'path'
            $record['diffHunk'] = Get-PrReviewText $Item 'diff_hunk' -Nullable
            $record['line'] = Get-PrReviewNumber $Item 'line' -Optional
            $record['originalLine'] = Get-PrReviewNumber $Item 'original_line' -Optional
            $record['reviewId'] = Get-PrReviewNumber $Item 'pull_request_review_id' -Optional
            $record['inReplyTo'] = Get-PrReviewNumber $Item 'in_reply_to_id' -Optional
        }
    }
    return $record
}

function Read-PrReviewListing([scriptblock]$Get, [string]$Path, [string]$Resource, [Nullable[long]]$PullNumber = $null) {
    $items = [Collections.Generic.List[object]]::new()
    $ids = [Collections.Generic.HashSet[long]]::new()
    $pullNumbers = [Collections.Generic.HashSet[long]]::new()
    $pages = 0
    $gap = $null
    $separator = if ($Path.Contains('?')) { '&' } else { '?' }
    for ($page = 1; ; $page++) {
        $data = & $Get "$Path${separator}per_page=100&page=$page" $page
        $problem = $data.problem
        if ($null -eq $problem) {
            try {
                $document = [Text.Json.JsonDocument]::Parse([ReadOnlyMemory[byte]]::new($data.bytes))
                try {
                    $array = $document.RootElement
                    if ($array.ValueKind -ne [Text.Json.JsonValueKind]::Array -or $array.GetArrayLength() -gt 100 -or
                        ($data.more -and $array.GetArrayLength() -eq 0)) { throw 'invalid-page-shape' }
                    $parsed = @(foreach ($item in $array.EnumerateArray()) {
                        $record = ConvertTo-PrReviewRecord $item $Resource
                        if (-not $ids.Add($record.id) -or ($Resource -ceq 'pullRequests' -and -not $pullNumbers.Add($record.number))) {
                            throw 'duplicate-record'
                        }
                        $record
                    })
                    $items.AddRange($parsed)
                } finally { $document.Dispose() }
            } catch { $problem = 'invalid-page-data' }
        }
        if ($null -ne $problem) {
            $gap = [ordered]@{ resource = $Resource; pullNumber = $PullNumber; page = $page; reason = $problem; httpStatus = $data.httpStatus }
            break
        }
        $pages++
        if (-not $data.more) { break }
    }
    return @{ items = $items.ToArray(); pages = $pages; gap = $gap }
}

function Get-PrReviewExport([scriptblock]$Get, [string]$Repo) {
    $started = [DateTimeOffset]::UtcNow.ToString('o')
    $repoPath = "/repos/$Repo"
    $pulls = Read-PrReviewListing $Get "$repoPath/pulls?state=all&sort=created&direction=asc" 'pullRequests'
    $gaps = [Collections.Generic.List[object]]::new()
    $counts = [ordered]@{
        open = 0; closed = 0; merged = 0; discussionComments = 0; reviews = 0; inlineComments = 0; replies = 0
    }
    $pages = [ordered]@{ pullRequests = $pulls.pages; discussionComments = 0; reviews = 0; inlineComments = 0 }
    if ($null -ne $pulls.gap) { $gaps.Add($pulls.gap) }

    foreach ($pull in $pulls.items) {
        $number = $pull.number
        $counts[$pull.state]++
        $listings = [ordered]@{
            discussionComments = "$repoPath/issues/$number/comments"
            reviews = "$repoPath/pulls/$number/reviews"
            inlineComments = "$repoPath/pulls/$number/comments"
        }
        foreach ($resource in $listings.Keys) {
            $listing = Read-PrReviewListing $Get $listings[$resource] $resource $number
            $pull[$resource] = $listing.items
            $pages[$resource] += $listing.pages
            $counts[$resource] += $listing.items.Count
            if ($null -ne $listing.gap) { $gaps.Add($listing.gap) }
        }
        $counts.replies += @($pull.inlineComments | Where-Object { $null -ne $_.inReplyTo }).Count
    }

    return [ordered]@{
        schemaVersion = 1
        repository = $Repo
        startedAt = $started
        finishedAt = [DateTimeOffset]::UtcNow.ToString('o')
        complete = $gaps.Count -eq 0
        counts = $counts
        pages = $pages
        gaps = $gaps.ToArray()
        pullRequests = $pulls.items
    }
}

function Write-PrReviewExport([Collections.IDictionary]$OutputPath, [Collections.IDictionary]$Export) {
    $output = [IO.File]::Open($OutputPath.temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $moved = $false
    try {
        try {
            $writer = [IO.StreamWriter]::new($output, [Text.UTF8Encoding]::new($false))
            try { $writer.WriteLine((ConvertTo-Json -InputObject $Export -Depth 12 -ErrorAction Stop)) }
            finally { $writer.Dispose() }
        } finally { $output.Dispose() }
        [IO.File]::Move($OutputPath.temporary, $OutputPath.final)
        $moved = $true
    } finally {
        if (-not $moved) { [IO.File]::Delete($OutputPath.temporary) }
    }
}

function Write-PrReviewSummary([string]$ExportFile, [Collections.IDictionary]$Export) {
    [Console]::WriteLine((ConvertTo-Json -Compress -Depth 6 -InputObject ([ordered]@{
        export = $ExportFile; complete = $Export.complete; counts = $Export.counts; pages = $Export.pages; gaps = $Export.gaps
    })))
}

# Dot-sourcing exposes the functions for synthetic local tests without touching the network or disk.
if ($MyInvocation.InvocationName -eq '.') { return }

if ($env:GITHUB_ACTIONS -ceq 'true' -or $env:CI -in 'true', '1') {
    [Console]::Error.WriteLine('The private GitHub export runs locally outside CI.')
    exit 2
}
if ($Repository -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9-]*/(?=[A-Za-z0-9_.-]*[A-Za-z0-9_-])[A-Za-z0-9_.-]+\z') {
    [Console]::Error.WriteLine('Supply a GitHub repository in owner/name form.')
    exit 2
}

try { $token = Get-PrReviewToken }
catch { $token = $null }
if ($null -eq $token) {
    [Console]::Error.WriteLine('GitHub read access is required through GH_TOKEN or local GitHub CLI authentication.')
    exit 2
}

$stage = 'local checkout and output validation'
try {
    $top = & git -C $Root rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -ne 0 -or $top -isnot [string]) { throw 'invalid-checkout' }
    $top = [IO.Path]::GetFullPath($top)
    $name = New-PrReviewFileName
    $null = New-PrReviewOutput $top $name

    $stage = 'read-only GitHub listing'
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $get = {
            param($path, $page)
            Get-PrReviewPage $client $token $path $page
        }
        $export = Get-PrReviewExport $get $Repository
    } finally { $client.Dispose() }

    $stage = 'writing the private export'
    $outputPath = New-PrReviewOutput $top $name
    Write-PrReviewExport $outputPath $export
    Write-PrReviewSummary $outputPath.relative $export
    if (-not $export.complete) { exit 2 }
    exit 0
} catch {
    [Console]::Error.WriteLine("The private GitHub export could not be completed during $stage.")
    exit 2
}
