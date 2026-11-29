#Requires -Version 7
<#
.SYNOPSIS
    Repository guard: fails when private data could be published.

.DESCRIPTION
    Scans every file Git would publish (tracked files plus untracked files that are not
    ignored, i.e. `git ls-files --cached --others --exclude-standard`), both as it is on
    disk and, where that differs or the file is gone, as it is staged. Fails with exit
    code 1 when:
      - a path under priv/ is tracked or not ignored, or
      - a file name or file content contains the reserved private token (case-sensitive,
        not part of a longer letter/digit run, so "Foo_<token>" and "<token>.Lib" also match).

    With -CommitRange, also scans the paths and contents changed in every included
    commit and the complete commit messages. This catches data removed by a later commit.
    Only locations are printed, with private tokens redacted from path names. This script
    is excluded from its own scan and assembles the token from parts.

    Exit codes: 0 clean, 1 violations found, 2 environment error (for example, not a Git
    repository). Runs on Windows and Linux PowerShell 7.

.PARAMETER Root
    Any directory inside the repository to scan. Defaults to the repository that contains
    this script.

.PARAMETER CommitRange
    A two-dot Git range (<base>..<head>) with both endpoints available locally. Use
    ..<head> to scan all ancestors of the head, including the root commit.

.EXAMPLE
    pwsh -NoProfile -File scripts/check-private-data.ps1

.EXAMPLE
    pwsh -NoProfile -File scripts/check-private-data.ps1 -CommitRange 'origin/main..HEAD'
#>
[CmdletBinding()]
param(
    [string]$Root = (Join-Path $PSScriptRoot '..'),
    [string]$CommitRange
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Assembled from parts on purpose: the literal must not appear in any tracked file.
$Token = 'S' + 'TX'
$TokenPattern = [regex]::new("(?<![A-Za-z0-9])$Token(?![A-Za-z0-9])", [Text.RegularExpressions.RegexOptions]::CultureInvariant)
$PrivatePrefix = 'priv/'
$BinarySniffLength = 8000

function Get-RepositoryTop([string]$Directory) {
    $top = & git -C $Directory rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($top)) {
        throw "Not a Git repository: $Directory"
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
    $raw = [Text.Encoding]::UTF8.GetString((Read-GitBytes $Top $Arguments))
    return $raw.Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)
}

function Get-PublishableFiles([string]$Top) {
    $arguments = 'ls-files', '-z', '--cached', '--others', '--exclude-standard'
    # Case-sensitive: Git paths that differ only by case are different files.
    return @(Get-GitRecords $Top $arguments | Sort-Object -Unique -CaseSensitive)
}

# Index entries whose staged content the working-tree scan cannot see: the file on disk
# differs from what was staged, or is gone.
function Get-HiddenIndexEntries([string]$Top) {
    $changed = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($path in Get-GitRecords $Top 'diff-files', '-z', '--name-only') { [void]$changed.Add($path) }

    foreach ($record in Get-GitRecords $Top 'ls-files', '-z', '--stage') {
        # <mode> <object id> <stage>TAB<path>
        $details, $path = $record.Split("`t", 2)
        $mode, $objectId = $details.Split(' ')[0, 1]
        if ($mode -eq '160000') { continue }  # submodule
        $onDisk = Test-Path -LiteralPath (Join-Path $Top $path) -PathType Leaf
        if ($onDisk -and -not $changed.Contains($path)) { continue }
        [pscustomobject]@{ Path = $path; ObjectId = $objectId }
    }
}

function Format-PathLocation([string]$RelativePath) {
    if ($RelativePath.StartsWith($PrivatePrefix, [StringComparison]::Ordinal)) {
        return "$PrivatePrefix<private>"
    }
    # Escape control characters and prevent a path from forming a CI log command.
    $location = $TokenPattern.Replace($RelativePath, '<private>') -creplace '[\p{Cc}\p{Cf}]', '?'
    if ($location.StartsWith('::') -or $location.StartsWith('##[')) { return "./$location" }
    return $location
}

function Test-IsBinary([byte[]]$Bytes) {
    $limit = [Math]::Min($Bytes.Length, $BinarySniffLength)
    for ($i = 0; $i -lt $limit; $i++) { if ($Bytes[$i] -eq 0) { return $true } }
    return $false
}

function Find-TokenInText([string]$RelativePath, [byte[]]$Bytes) {
    $text = [Text.Encoding]::UTF8.GetString($Bytes)
    $lines = $text.Split("`n")
    for ($i = 0; $i -lt $lines.Length; $i++) {
        if ($TokenPattern.IsMatch($lines[$i])) { "${RelativePath}:$($i + 1): private token found" }
    }
}

function Find-TokenInBinary([string]$RelativePath, [byte[]]$Bytes) {
    $views = @([Text.Encoding]::Latin1.GetString($Bytes), [Text.Encoding]::Unicode.GetString($Bytes))
    if ($Bytes.Length -gt 1) { $views += [Text.Encoding]::Unicode.GetString($Bytes, 1, $Bytes.Length - 1) }
    foreach ($view in $views) {
        if ($TokenPattern.IsMatch($view)) { return "${RelativePath}: private token found (binary file)" }
    }
}

function Find-TokenInContent([string]$RelativePath, [byte[]]$Bytes) {
    if (Test-IsBinary $Bytes) { Find-TokenInBinary $RelativePath $Bytes }
    else { Find-TokenInText $RelativePath $Bytes }
}

function Get-Violations([string]$Top, [string[]]$Files, [string]$SelfRelative) {
    foreach ($relative in $Files) {
        if ($relative -ceq $SelfRelative) { continue }
        $location = Format-PathLocation $relative
        if ($relative.StartsWith($PrivatePrefix, [StringComparison]::Ordinal)) {
            "${location}: path under $PrivatePrefix is tracked or not ignored"
            continue
        }
        if ($TokenPattern.IsMatch($relative)) { "${location}: private token found in file path" }

        $full = Join-Path $Top $relative
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }  # deleted or submodule
        Find-TokenInContent $location ([IO.File]::ReadAllBytes($full))
    }
}

# The same content scan for what is staged for the next commit but no longer what is on disk.
function Get-IndexViolations([string]$Top, [string]$SelfRelative) {
    foreach ($entry in Get-HiddenIndexEntries $Top) {
        # Paths under priv/ are already reported above; their content is never read.
        if ($entry.Path -ceq $SelfRelative -or
            $entry.Path.StartsWith($PrivatePrefix, [StringComparison]::Ordinal)) { continue }
        $bytes = Read-GitBytes $Top 'cat-file', 'blob', $entry.ObjectId
        $location = Format-PathLocation $entry.Path
        foreach ($violation in Find-TokenInContent $location $bytes) { "$violation (staged content)" }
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

function Get-CommitViolations([string]$Top, [string]$Commit, [string]$SelfRelative) {
    $message = Read-GitBytes $Top 'show', '--no-patch', '--no-notes', '--no-show-signature', '--format=format:%B', '--encoding=UTF-8', $Commit, '--'
    Find-TokenInText "commit $Commit message" $message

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
        if ($path -ceq $SelfRelative -or -not $seen.Add("$objectId`0$path")) { continue }
        $location = "commit $Commit $(Format-PathLocation $path)"
        if ($path.StartsWith($PrivatePrefix, [StringComparison]::Ordinal)) {
            "${location}: path under $PrivatePrefix is committed"
            continue
        }
        if ($TokenPattern.IsMatch($path)) { "${location}: private token found in file path" }
        if ($mode -ne '160000') {
            Find-TokenInContent $location (Read-GitBytes $Top 'cat-file', 'blob', $objectId)
        }
    }
}

try {
    $top = Get-RepositoryTop ([IO.Path]::GetFullPath($Root))
    $files = @(Get-PublishableFiles $top)  # keeps .Count valid for zero or one file
    $selfRelative = [IO.Path]::GetRelativePath($top, $PSCommandPath).Replace('\', '/')
    $commits = @()
    if ($PSBoundParameters.ContainsKey('CommitRange')) { $commits = @(Get-RangeCommits $top $CommitRange) }
    $violations = @(Get-Violations $top $files $selfRelative) +
        @(Get-IndexViolations $top $selfRelative)
    if ($commits.Count -gt 0) {
        $violations += @(foreach ($commit in $commits) { Get-CommitViolations $top $commit $selfRelative })
    }
} catch {
    Write-Error "Private-data guard could not run: $(Format-PathLocation $_.Exception.Message)" -ErrorAction Continue
    exit 2
}

foreach ($line in $violations) { Write-Output $line }
Write-Output "Private-data guard: $($files.Count) file(s) checked, $($violations.Count) violation(s)."
if ($PSBoundParameters.ContainsKey('CommitRange')) {
    Write-Output "Private-data guard: $($commits.Count) commit(s) checked."
}
if ($violations.Count -gt 0) {
    Write-Output 'Remove private names and data from these files (use synthetic examples), and keep priv/ ignored.'
    exit 1
}
exit 0
