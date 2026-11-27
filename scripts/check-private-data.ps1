#Requires -Version 7
<#
.SYNOPSIS
    Repository guard: fails when private data could be published.

.DESCRIPTION
    Scans every file Git would publish (tracked files plus untracked files that are not
    ignored, i.e. `git ls-files --cached --others --exclude-standard`) and fails with exit
    code 1 when:
      - a path under priv/ is tracked or not ignored, or
      - a file name or file content contains the reserved private token (case-sensitive,
        not part of a longer letter/digit run, so "Foo_<token>" and "<token>.Lib" also match).

    Only file:line locations are printed, never the matching text, so the guard does not
    copy private data into CI logs. This script is excluded from its own scan, and it
    assembles the token from parts so the literal never appears in the tree.

    Exit codes: 0 clean, 1 violations found, 2 environment error (for example, not a Git
    repository). Runs on Windows and Linux PowerShell 7.

.PARAMETER Root
    Any directory inside the repository to scan. Defaults to the repository that contains
    this script.

.EXAMPLE
    pwsh -NoProfile -File scripts/check-private-data.ps1
#>
[CmdletBinding()]
param(
    [string]$Root = (Join-Path $PSScriptRoot '..')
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

function Get-PublishableFiles([string]$Top) {
    $previous = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $raw = (& git -C $Top ls-files -z --cached --others --exclude-standard) -join ''
        if ($LASTEXITCODE -ne 0) { throw 'git ls-files failed' }
    } finally {
        [Console]::OutputEncoding = $previous
    }
    return @($raw.Split([char]0, [StringSplitOptions]::RemoveEmptyEntries) | Sort-Object -Unique)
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

function Get-Violations([string]$Top, [string[]]$Files, [string]$SelfRelative) {
    foreach ($relative in $Files) {
        if ($relative -ceq $SelfRelative) { continue }
        if ($relative.StartsWith($PrivatePrefix, [StringComparison]::Ordinal)) {
            "${relative}: path under $PrivatePrefix is tracked or not ignored"
            continue
        }
        if ($TokenPattern.IsMatch($relative)) { "${relative}: private token found in file path" }

        $full = Join-Path $Top $relative
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }  # deleted or submodule
        $bytes = [IO.File]::ReadAllBytes($full)
        if (Test-IsBinary $bytes) { Find-TokenInBinary $relative $bytes }
        else { Find-TokenInText $relative $bytes }
    }
}

try {
    $top = Get-RepositoryTop ([IO.Path]::GetFullPath($Root))
    $files = Get-PublishableFiles $top
    $selfRelative = [IO.Path]::GetRelativePath($top, $PSCommandPath).Replace('\', '/')
    $violations = @(Get-Violations $top $files $selfRelative)
} catch {
    Write-Error "Private-data guard could not run: $($_.Exception.Message)" -ErrorAction Continue
    exit 2
}

foreach ($line in $violations) { Write-Output $line }
Write-Output "Private-data guard: $($files.Count) file(s) checked, $($violations.Count) violation(s)."
if ($violations.Count -gt 0) {
    Write-Output 'Remove private names and data from these files (use synthetic examples), and keep priv/ ignored.'
    exit 1
}
exit 0
