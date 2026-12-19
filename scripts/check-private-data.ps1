#Requires -Version 7
<#
.SYNOPSIS
    Repository guard: fails when private data could be published.

.DESCRIPTION
    Scans every file Git would publish (tracked files plus untracked files that are not
    ignored, i.e. `git ls-files --cached --others --exclude-standard`), as it is on
    disk and independently as it is staged. Fails with exit
    code 1 when:
      - a path under priv/ is tracked or not ignored, or
      - a file name or file content contains the reserved private token or a supplied
        private term, or
      - an image contains prohibited metadata or cannot be inspected as a valid image.

    With -CommitRange, also scans the paths and contents changed in every included
    commit and the complete commit messages. This catches data removed by a later commit.
    Reports rule IDs and safe locations. The guard assembles its marker from parts so
    the script itself can be scanned with the same rules as other files.

    Exit codes: 0 clean, 1 violations found, 2 environment error (for example, not a Git
    repository). Runs on Windows and Linux PowerShell 7.

.PARAMETER Root
    Any directory inside the repository to scan. Defaults to the repository that contains
    this script.

.PARAMETER CommitRange
    A two-dot Git range (<base>..<head>) with both endpoints available locally. Use
    ..<head> to scan all ancestors of the head, including the root commit.

.PARAMETER AllRefs
    Audit the complete history available from local refs and linked worktree HEADs.

.PARAMETER CompareRemote
    Compare branches, tags and PR refs from this configured remote with the audited
    local object IDs. This read-only comparison also enables AllRefs.

.PARAMETER DistributionRoot
    Inspect assets in explicit distribution directories. Use extracted payloads for archives.
    Relative directories start at the repository root.

.PARAMETER PrReviewExportPath
    Read a GitHub pull request export created by export-private-pr-review.ps1 and inspect
    its decoded text. Keep the export in ignored, untracked priv/ storage.

.PARAMETER DenylistPath
    A UTF-8 file with one literal term per line, kept in ignored, untracked priv/ storage.
    Relative paths start at the repository root. Blank lines are ignored and terms are
    matched without regard to case.

.PARAMETER PublicationAudit
    Require a readable, nonempty private denylist for a local publication audit.

.EXAMPLE
    pwsh -NoProfile -File scripts/check-private-data.ps1

.EXAMPLE
    pwsh -NoProfile -File scripts/check-private-data.ps1 -CommitRange 'origin/main..HEAD'
#>
[CmdletBinding()]
param(
    [string]$Root = (Join-Path $PSScriptRoot '..'),
    [string]$CommitRange,
    [switch]$AllRefs,
    [string]$CompareRemote,
    [string[]]$DistributionRoot,
    [string]$PrReviewExportPath,
    [string]$DenylistPath,
    [switch]$PublicationAudit
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Assembled from parts on purpose: the literal must not appear in any tracked file.
$Token = 'S' + 'TX'
$TokenPattern = [regex]::new("(?<![A-Za-z0-9])$Token(?![A-Za-z0-9])", [Text.RegularExpressions.RegexOptions]::CultureInvariant)
$PrivatePrefix = 'priv/'
$BinarySniffLength = 8000
$Utf8 = [Text.UTF8Encoding]::new($false, $true)
$DenylistPattern = $null
$RedactionPattern = $TokenPattern

function Get-RepositoryTop([string]$Directory) {
    $top = & git -C $Directory rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($top)) {
        throw 'Not a Git repository.'
    }
    return [IO.Path]::GetFullPath($top.Trim())
}

# Reads Git output byte-for-byte and keeps Git errors from echoing a private path or message.
function Read-GitBytes([string]$Top, [string[]]$Arguments) {
    $start = [Diagnostics.ProcessStartInfo]::new('git')
    foreach ($argument in '-C', $Top) { $start.ArgumentList.Add($argument) }
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    $content = [IO.MemoryStream]::new()
    try {
        $stderr = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $process.StandardOutput.BaseStream.CopyTo($content)
        $null = $stderr.GetAwaiter().GetResult()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "git $($Arguments[0]) failed" }
        return , $content.ToArray()
    } finally {
        $content.Dispose()
        $process.Dispose()
    }
}

# Runs a Git command that prints NUL-terminated records (pass -z) and returns the records.
function Get-GitRecords([string]$Top, [string[]]$Arguments) {
    $raw = $Utf8.GetString((Read-GitBytes $Top $Arguments))
    return $raw.Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)
}

function Get-PublishableFiles([string]$Top) {
    $arguments = 'ls-files', '-z', '--cached', '--others', '--exclude-standard'
    $paths = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
    foreach ($path in Get-GitRecords $Top $arguments) { [void]$paths.Add($path) }
    foreach ($path in $paths) { $path }
}

# The staged blob is authoritative even when the working tree is clean or its file is gone.
function Get-IndexEntries([string]$Top) {
    foreach ($record in Get-GitRecords $Top 'ls-files', '-z', '--stage') {
        # <mode> <object id> <stage>TAB<path>
        $details, $path = $record.Split("`t", 2)
        if ($null -eq $path -or $details -cnotmatch '^([0-7]{6}) ([a-f0-9]+) [0-3]$') {
            throw 'Unexpected git index record.'
        }
        [pscustomobject]@{ Path = $path; Mode = $Matches[1]; ObjectId = $Matches[2] }
    }
}

function Test-PrivatePath([string]$RelativePath) {
    return $RelativePath.StartsWith($PrivatePrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Resolve-IgnoredPrivateInput([string]$Top, [string]$Path, [object[]]$IndexEntries) {
    if ([string]::IsNullOrWhiteSpace($Path)) { throw 'A local private file path is required.' }
    $full = [IO.Path]::GetFullPath($Path, $Top)
    $relative = [IO.Path]::GetRelativePath($Top, $full).Replace([IO.Path]::DirectorySeparatorChar, [char]'/')
    if (-not (Test-PrivatePath $relative) -or ($IsWindows -and $relative.Contains(':'))) {
        throw 'Keep the private input in an ordinary file under priv/.'
    }

    $comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
    foreach ($entry in $IndexEntries) {
        if ($entry.Path.Equals($relative, $comparison)) { throw 'The private input must be untracked.' }
    }
    $null = Read-GitBytes $Top 'check-ignore', '-q', '--', $relative

    # Check each component before opening the input.
    $current = $Top
    foreach ($component in $relative.Split('/')) {
        $current = Join-Path $current $component
        $item = Get-Item -LiteralPath $current -Force
        if ($item.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) {
            throw 'Private input links and devices are not allowed.'
        }
    }
    if ($item -isnot [IO.FileInfo]) { throw 'The private input must be a file.' }
    return $full
}

function Read-Denylist([string]$Top, [string]$Path, [object[]]$IndexEntries) {
    $full = Resolve-IgnoredPrivateInput $Top $Path $IndexEntries
    $terms = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in [IO.File]::ReadAllLines($full, $Utf8)) {
        $term = $line.Trim()
        if ($term.Length -gt 0) { [void]$terms.Add($term) }
    }
    if ($terms.Count -eq 0) { throw 'The denylist must contain a term.' }
    $literals = ($terms | Sort-Object -Property Length -Descending | ForEach-Object { [regex]::Escape($_) }) -join '|'
    return [regex]::new("(?i:$literals)", [Text.RegularExpressions.RegexOptions]::CultureInvariant)
}

function Test-DenylistTerm([string]$Value) {
    return $null -ne $DenylistPattern -and $DenylistPattern.IsMatch($Value)
}

function Format-Location([string]$Value) {
    # Escape control characters and prevent a location from forming a CI log command.
    $location = $RedactionPattern.Replace($Value, '<private>') -creplace '[\p{Cc}\p{Cf}]', '?'
    if ($location.StartsWith('::') -or $location.StartsWith('##[')) { return "./$location" }
    return $location
}

function Format-PathLocation([string]$RelativePath) {
    if (Test-PrivatePath $RelativePath) { return "$PrivatePrefix<private>" }
    return (Format-Location $RelativePath)
}

function Test-IsBinary([byte[]]$Bytes) {
    $limit = [Math]::Min($Bytes.Length, $BinarySniffLength)
    for ($i = 0; $i -lt $limit; $i++) { if ($Bytes[$i] -eq 0) { return $true } }
    return $false
}

function Get-TextFindings([string]$Location, [byte[]]$Bytes, [string]$Suffix = '') {
    $text = [Text.Encoding]::UTF8.GetString($Bytes)
    $lines = $text.Split("`n")
    for ($i = 0; $i -lt $lines.Length; $i++) {
        $lineLocation = "${Location}:$($i + 1)"
        if ($TokenPattern.IsMatch($lines[$i])) { "[private-token] ${lineLocation}: private token found$Suffix" }
        if (Test-DenylistTerm $lines[$i]) { "[private-term] ${lineLocation}: private term found$Suffix" }
    }
}

function Get-BinaryFindings([string]$Location, [byte[]]$Bytes, [string]$Suffix) {
    $views = @([Text.Encoding]::UTF8.GetString($Bytes), [Text.Encoding]::Latin1.GetString($Bytes),
        [Text.Encoding]::Unicode.GetString($Bytes))
    if ($Bytes.Length -gt 1) { $views += [Text.Encoding]::Unicode.GetString($Bytes, 1, $Bytes.Length - 1) }
    $hasToken = $false
    $hasPrivateTerm = $false
    foreach ($view in $views) {
        $hasToken = $hasToken -or $TokenPattern.IsMatch($view)
        $hasPrivateTerm = $hasPrivateTerm -or (Test-DenylistTerm $view)
    }
    if ($hasToken) { "[private-token] ${Location}: private token found (binary file)$Suffix" }
    if ($hasPrivateTerm) { "[private-term] ${Location}: private term found (binary file)$Suffix" }
}

function Get-ContentFindings([string]$RelativePath, [string]$Location, [byte[]]$Bytes, [string]$Suffix = '') {
    if (Test-IsBinary $Bytes) { Get-BinaryFindings $Location $Bytes $Suffix }
    else { Get-TextFindings $Location $Bytes $Suffix }

    $findPrivateTerm = { param([string]$Value) $TokenPattern.IsMatch($Value) -or (Test-DenylistTerm $Value) }
    foreach ($rule in Get-ImageAuditFindings -RelativePath $RelativePath -Bytes $Bytes -FindPrivateTerm $findPrivateTerm) {
        "[$rule] ${Location}: image audit finding$Suffix"
    }
}

function Get-PathFindings([string]$RelativePath, [string]$Location, [string]$PrivatePathMessage, [string]$Suffix = '') {
    if (Test-PrivatePath $RelativePath) {
        "[private-path] ${Location}: $PrivatePathMessage$Suffix"
        return
    }
    if ($TokenPattern.IsMatch($RelativePath)) { "[private-token] ${Location}: private token found in file path$Suffix" }
    if (Test-DenylistTerm $RelativePath) { "[private-term] ${Location}: private term found in file path$Suffix" }
}

function Test-LinkedAncestor([string]$Top, [string]$RelativePath) {
    $components = $RelativePath.Split('/')
    $ancestor = $Top
    for ($i = 0; $i -lt $components.Length - 1; $i++) {
        $ancestor = [IO.Path]::Combine($ancestor, $components[$i])
        try { $attributes = [IO.File]::GetAttributes($ancestor) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $false }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return $true }
        if (-not ($attributes -band [IO.FileAttributes]::Directory)) { return $false }
    }
    return $false
}

function Get-WorktreeFindings([string]$Top, [string[]]$Files, [Collections.Generic.List[string]]$IncompleteLocations) {
    foreach ($relative in $Files) {
        $location = Format-PathLocation $relative
        Get-PathFindings $relative $location 'path under priv/ is tracked or not ignored'
        if (Test-PrivatePath $relative) { continue }
        if (Test-LinkedAncestor $Top $relative) {
            $IncompleteLocations.Add($location)
            continue
        }

        $full = Join-Path $Top $relative
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }  # deleted or submodule
        $file = Get-Item -LiteralPath $full -Force
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $linkTarget = $file.PSObject.Properties['Target']
            if ($null -eq $linkTarget -or [string]::IsNullOrEmpty($linkTarget.Value)) {
                throw 'Could not inspect a linked file.'
            }
            $bytes = [Text.Encoding]::UTF8.GetBytes($linkTarget.Value)
        } else {
            $bytes = [IO.File]::ReadAllBytes($full)
        }
        Get-ContentFindings $relative $location $bytes
    }
}

function Get-IndexFindings([string]$Top, [object[]]$IndexEntries) {
    foreach ($entry in $IndexEntries) {
        $location = Format-PathLocation $entry.Path
        Get-PathFindings $entry.Path $location 'path under priv/ is tracked' ' (staged path)'
        if ((Test-PrivatePath $entry.Path) -or $entry.Mode -eq '160000') { continue }
        $bytes = Read-GitBytes $Top 'cat-file', 'blob', $entry.ObjectId
        Get-ContentFindings $entry.Path $location $bytes ' (staged content)'
    }
}

function Resolve-Commit([string]$Top, [string]$Revision) {
    $bytes = Read-GitBytes $Top 'rev-parse', '--verify', '--end-of-options', "$Revision^{commit}"
    return [Text.Encoding]::ASCII.GetString($bytes).Trim()
}

function Get-RangeCommits([string]$Top, [string]$Range) {
    $parts = $Range.Split('..')
    if ($parts.Count -ne 2 -or $parts[0].EndsWith('.') -or $parts[1].StartsWith('.') -or
        [string]::IsNullOrWhiteSpace($parts[1])) {
        throw 'CommitRange must be a two-dot range (<base>..<head>).'
    }
    $tip = Resolve-Commit $Top $parts[1]
    $arguments = @($tip)
    if ($parts[0] -ne '') { $arguments += '^' + (Resolve-Commit $Top $parts[0]) }
    $history = Read-GitBytes $Top ('rev-list', '--reverse' + $arguments)
    return [Text.Encoding]::ASCII.GetString($history).Split("`n", [StringSplitOptions]::RemoveEmptyEntries)
}

function Get-CommitFindings([string]$Top, [string]$Commit) {
    $message = Read-GitBytes $Top 'show', '--no-patch', '--no-notes', '--no-show-signature', '--format=format:%B', '--encoding=UTF-8', $Commit, '--'
    $commitLocation = "commit $(Format-Location $Commit)"
    Get-TextFindings "$commitLocation message" $message

    # A merge is compared to each parent. Disable rename pairing so a renamed file
    # is scanned at its new path, even when the content did not change.
    $records = @(Get-GitRecords $Top 'diff-tree', '--root', '-m', '-r', '-z', '--no-commit-id', '--no-renames', '--diff-filter=AMT', $Commit, '--')
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    for ($i = 0; $i -lt $records.Count; $i += 2) {
        $header = $records[$i]
        if ($i + 1 -ge $records.Count -or $header -cnotmatch '^:[0-7]{6} ([0-7]{6}) [a-f0-9]+ ([a-f0-9]+) [AMT]$') {
            throw "Unexpected git diff-tree output for commit $Commit"
        }
        $mode, $objectId = $Matches[1], $Matches[2]
        $path = $records[$i + 1]
        if (-not $seen.Add("$objectId`0$path")) { continue }
        $location = "$commitLocation $(Format-PathLocation $path)"
        Get-PathFindings $path $location 'path under priv/ is committed'
        if ((Test-PrivatePath $path) -or $mode -eq '160000') { continue }
        Get-ContentFindings $path $location (Read-GitBytes $Top 'cat-file', 'blob', $objectId)
    }
}

function Get-HistoryAudit([string]$Top, [string]$Remote, [bool]$CheckRemote) {
    $paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $checkedContent = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $objects = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $findings = [Collections.Generic.List[string]]::new()
    $gaps = [Collections.Generic.List[string]]::new()
    $summary = $null
    $remoteSummary = $null

    Get-PrivateAuditHistory -Top $Top | ForEach-Object {
        $record = $_
        switch ($record.Kind) {
            'Ref' {
                $location = "history ref $(Format-Location $record.Name)"
                foreach ($finding in Get-PathFindings $record.Name $location 'private history ref name') {
                    $findings.Add($finding)
                }
            }
            'Commit' {
                [void]$objects.Add($record.ObjectId)
                $location = "history commit $(Format-Location $record.ObjectId) message"
                foreach ($finding in Get-TextFindings $location $record.MessageBytes) { $findings.Add($finding) }
            }
            'Tag' {
                [void]$objects.Add($record.ObjectId)
                $location = "history tag $(Format-Location $record.Name)"
                foreach ($finding in Get-PathFindings $record.Name $location 'private history tag name') {
                    $findings.Add($finding)
                }
                foreach ($finding in Get-TextFindings "$location message" $record.MessageBytes) { $findings.Add($finding) }
            }
            'Tree' { [void]$objects.Add($record.ObjectId) }
            { $_ -in @('TreeEntry', 'DirectBlob') } {
                $path = if ($record.Kind -eq 'TreeEntry') { $record.Path } else { '' }
                $location = if ($path) { Format-PathLocation $path } else { Format-Location $record.ObjectId }
                if ($path -and $paths.Add($path)) {
                    foreach ($finding in Get-PathFindings $path "history path $location" 'path under priv/ is in history') {
                        $findings.Add($finding)
                    }
                }
                if ($record.Kind -eq 'TreeEntry' -and $record.ObjectType -ne 'blob') { break }

                # Check all names above, even when identical bytes have already been checked
                # under a filename with the same image format.
                $extension = [IO.Path]::GetExtension($path).ToLowerInvariant()
                $format = if (-not $path) { 'pathless' } elseif ($extension -in @('.png', '.svg')) { $extension } else { '' }
                if (-not $checkedContent.Add("$format`0$($record.ObjectId)")) { break }
                try {
                    $bytes = Read-PrivateHistoryGit $Top @('cat-file', 'blob', $record.ObjectId)
                    [void]$objects.Add($record.ObjectId)
                    foreach ($finding in Get-ContentFindings $path "history blob $location" $bytes) {
                        $findings.Add($finding)
                    }
                } catch {
                    $gaps.Add('history-blob-unreadable')
                }
            }
            'Gap' { $gaps.Add($record.Reason) }
            'Summary' { $summary = $record }
        }
    }

    if ($CheckRemote) {
        Get-PrivateAuditRemoteCoverage -Top $Top -Remote $Remote -AuditedObjectIds $objects | ForEach-Object {
            $record = $_
            switch ($record.Kind) {
                'RemoteRef' {
                    $location = "remote ref $(Format-Location $record.Name)"
                    foreach ($finding in Get-PathFindings $record.Name $location 'private remote ref name') {
                        $findings.Add($finding)
                    }
                }
                'Gap' { $gaps.Add($record.Reason) }
                'RemoteSummary' {
                    $remoteSummary = $record
                    if ($record.UncoveredCount -gt 0) { $gaps.Add('remote-objects-not-audited') }
                }
            }
        }
    }

    return [pscustomobject]@{
        Findings = $findings
        Gaps = $gaps
        Summary = $summary
        RemoteSummary = $remoteSummary
    }
}

$stage = 'initialization'
try {
    . (Join-Path $PSScriptRoot 'private-data-images.ps1')
    $stage = 'repository and index'
    $top = Get-RepositoryTop ([IO.Path]::GetFullPath($Root))
    $files = @(Get-PublishableFiles $top)  # keeps .Count valid for zero or one file
    $indexEntries = @(Get-IndexEntries $top)
    $stage = 'denylist validation'
    if ($PublicationAudit -or $PSBoundParameters.ContainsKey('DenylistPath')) {
        $DenylistPattern = Read-Denylist $top $DenylistPath $indexEntries
        $RedactionPattern = [regex]::new("$DenylistPattern|$TokenPattern", [Text.RegularExpressions.RegexOptions]::CultureInvariant)
    }
    $prReviewPath = $null
    if ($PSBoundParameters.ContainsKey('PrReviewExportPath')) {
        $stage = 'PR export validation'
        $prReviewPath = Resolve-IgnoredPrivateInput $top $PrReviewExportPath $indexEntries
    }
    $stage = 'commit range'
    $commits = @()
    if ($PSBoundParameters.ContainsKey('CommitRange')) { $commits = @(Get-RangeCommits $top $CommitRange) }
    $stage = 'working-tree scan'
    $incompleteLocations = [Collections.Generic.List[string]]::new()
    $violations = @(Get-WorktreeFindings $top $files $incompleteLocations)
    $stage = 'staged scan'
    $violations += @(Get-IndexFindings $top $indexEntries)
    if ($commits.Count -gt 0) {
        $stage = 'commit scan'
        $violations += @(foreach ($commit in $commits) { Get-CommitFindings $top $commit })
    }
    $history = $null
    $checkRemote = $PSBoundParameters.ContainsKey('CompareRemote')
    if ($AllRefs -or $checkRemote) {
        $stage = 'full history scan'
        . (Join-Path $PSScriptRoot 'private-data-history.ps1')
        $history = Get-HistoryAudit $top $CompareRemote $checkRemote
        $violations += @($history.Findings)
    }
    $distribution = $null
    if ($PSBoundParameters.ContainsKey('DistributionRoot')) {
        $stage = 'distribution image scan'
        . (Join-Path $PSScriptRoot 'private-data-assets.ps1')
        $distribution = Get-DistributionImageAudit -Top $top -Roots $DistributionRoot
        $violations += @($distribution.Findings)
    }
    $prReview = $null
    if ($null -ne $prReviewPath) {
        $stage = 'PR export scan'
        . (Join-Path $PSScriptRoot 'private-data-pr-review.ps1')
        $prReview = Get-PrivatePrReviewAudit -Path $prReviewPath
        $violations += @($prReview.Findings)
    }
} catch {
    [Console]::Error.WriteLine("[scan-incomplete] Private-data guard could not run during $stage.")
    exit 2
}

foreach ($line in $violations) { Write-Output $line }
foreach ($location in $incompleteLocations) {
    [Console]::Error.WriteLine("[scan-incomplete] ${location}: cannot inspect a worktree file below a linked directory.")
}
$checkedFiles = $files.Count - $incompleteLocations.Count
Write-Output "Private-data guard: $checkedFiles file(s) checked, $($violations.Count) violation(s)."
if ($PSBoundParameters.ContainsKey('CommitRange')) {
    Write-Output "Private-data guard: $($commits.Count) commit(s) checked."
}
if ($null -ne $distribution) {
    Write-Output "Distribution image audit: $($distribution.RootCount) root(s), $($distribution.ImageCount) image(s) checked."
    foreach ($gap in $distribution.Gaps) { [Console]::Error.WriteLine("[scan-incomplete] Distribution audit: $gap.") }
}
if ($null -ne $prReview) {
    Write-Output ("Private PR review: $($prReview.PullRequestCount) PRs, $($prReview.DiscussionCommentCount) discussion comments, " +
        "$($prReview.ReviewCount) reviews, $($prReview.InlineCommentCount) inline comments.")
    foreach ($gap in $prReview.Gaps) { [Console]::Error.WriteLine("[scan-incomplete] PR review audit: $gap.") }
}
if ($null -ne $history) {
    $summary = $history.Summary
    if ($null -ne $summary) {
        $head = Format-Location $summary.Head
        Write-Output ("Local history: HEAD $head, $($summary.WorktreeCount) worktree(s), $($summary.RefCount) refs, " +
            "$($summary.CommitCount) commits, $($summary.TreeCount) trees, $($summary.BlobCount) blobs, " +
            "$($summary.TagCount) annotated tags, $($summary.DistinctPathCount) paths.")
    }
    $remote = $history.RemoteSummary
    if ($null -ne $remote) {
        Write-Output ("Remote coverage: $($remote.BranchCount) branches, $($remote.TagCount) tags, $($remote.PullRefCount) PR refs, " +
            "$($remote.UncoveredCount) uncovered ($($remote.PresentButUnauditedCount) present locally without an audit, " +
            "$($remote.UnverifiedLocallyCount) unverified locally).")
    } elseif ($checkRemote) {
        Write-Output 'Remote coverage: incomplete.'
    } else {
        Write-Output 'Remote coverage: unverified.'
    }
    foreach ($gap in $history.Gaps) { [Console]::Error.WriteLine("[scan-incomplete] History audit: $gap.") }
}
if ($incompleteLocations.Count -gt 0 -or ($null -ne $history -and $history.Gaps.Count -gt 0) -or
    ($null -ne $distribution -and $distribution.Gaps.Count -gt 0) -or
    ($null -ne $prReview -and $prReview.Gaps.Count -gt 0)) { exit 2 }
if ($violations.Count -gt 0) {
    Write-Output 'Remove private names and data from these files (use synthetic examples), and keep priv/ ignored.'
    exit 1
}
exit 0
