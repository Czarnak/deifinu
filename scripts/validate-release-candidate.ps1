[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$EventName,
    [Parameter(Mandatory)][string]$Ref,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-f]{40}\z')][string]$ExpectedSha,
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\z')][string]$Repository,
    [Parameter(Mandatory)][string]$OutputPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-notes.ps1')

if ($EventName -cne 'workflow_dispatch' -or $Ref -cne 'refs/heads/main') {
    throw 'Release candidates must be dispatched from main.'
}
if ([string]::IsNullOrWhiteSpace($env:GH_TOKEN)) {
    throw 'A read token for GitHub Actions workflow results is required.'
}

function Assert-SuccessfulWorkflow([string]$Workflow) {
    $uri = "https://api.github.com/repos/$Repository/actions/workflows/$Workflow/runs?branch=main&event=push&head_sha=$ExpectedSha&per_page=100"
    $request = @{
        Uri = $uri
        Method = 'Get'
        Authentication = 'Bearer'
        Token = ConvertTo-SecureString -String $env:GH_TOKEN -AsPlainText
        Headers = @{ Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }
        TimeoutSec = 30
        MaximumRedirection = 0
    }
    try { $response = Invoke-RestMethod @request }
    catch { throw "Could not read $Workflow run records from GitHub Actions." }

    if ($null -eq $response -or $response -is [array] -or
        $null -eq $response.PSObject.Properties['total_count'] -or
        $null -eq $response.PSObject.Properties['workflow_runs'] -or
        ($response.total_count -isnot [int] -and $response.total_count -isnot [long]) -or
        $response.workflow_runs -isnot [array] -or
        $response.total_count -ne $response.workflow_runs.Count -or $response.workflow_runs.Count -gt 100) {
        throw "GitHub returned an incomplete or invalid run list for $Workflow."
    }
    if ($response.workflow_runs.Count -eq 0) {
        throw "No main push run of $Workflow exists for $ExpectedSha."
    }

    $seenIds = [Collections.Generic.HashSet[long]]::new()
    $runs = foreach ($run in $response.workflow_runs) {
        if ($run.head_sha -cne $ExpectedSha -or $run.head_branch -cne 'main' -or $run.event -cne 'push') {
            throw "GitHub returned a run outside the requested main push scope for $Workflow."
        }
        try { $created = [DateTimeOffset]$run.created_at }
        catch { throw "GitHub returned an invalid run date for $Workflow." }
        if (($run.id -isnot [int] -and $run.id -isnot [long]) -or $run.id -lt 1 -or
            -not $seenIds.Add($run.id) -or $created -eq [DateTimeOffset]::MinValue) {
            throw "GitHub returned an invalid run identity for $Workflow."
        }
        [pscustomobject]@{
            Id = [long]$run.id
            Created = $created
            Status = $run.status
            Conclusion = $run.conclusion
        }
    }
    $current = $runs | Sort-Object -Property Created, Id -Descending | Select-Object -First 1
    if ($current.Status -cne 'completed' -or $current.Conclusion -cne 'success') {
        throw "The latest $Workflow main push run for $ExpectedSha (run $($current.Id)) must complete successfully."
    }
    Write-Host "Verified successful $Workflow main push run $($current.Id)."
}

function Invoke-ReleaseCheck([string]$Script, [string[]]$Arguments) {
    & pwsh -NoLogo -NoProfile -File (Join-Path $PSScriptRoot $Script) @Arguments | Write-Host
    if ($LASTEXITCODE -ne 0) { throw "Release check $Script failed (exit $LASTEXITCODE)." }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $repoRoot
try {
    $head = & git rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0 -or $head -cne $ExpectedSha) {
        throw 'The checked-out commit does not match the dispatched SHA.'
    }
    $changes = & git status --porcelain --untracked-files=no
    if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Release checks require tracked files to match the dispatched commit.' }
    $baseline = & git rev-parse --verify 'HEAD^1'
    if ($LASTEXITCODE -ne 0 -or $baseline -cnotmatch '\A[0-9a-f]{40}\z') {
        throw 'The dispatched commit needs a first parent for release validation.'
    }

    $properties = [xml](Get-Content -LiteralPath 'Version.props' -Raw)
    $versions = $properties.SelectNodes('/Project/PropertyGroup/Version')
    $version = if ($versions.Count -eq 1) { $versions[0].InnerText.Trim() } else { '' }
    if ($version -cnotmatch '\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-rc\.(?:0|[1-9][0-9]*)\z') {
        throw 'M5 releases require a canonical major.minor.patch-rc.N product version.'
    }
    try { $null = [System.Management.Automation.SemanticVersion]::new($version) }
    catch { throw 'The M5 release candidate version exceeds the supported range.' }
    $null = Get-ReleaseNotes (Join-Path $repoRoot 'CHANGELOG.md') $version
    $tag = "v$version"

    Assert-SuccessfulWorkflow 'ci.yml'
    Assert-SuccessfulWorkflow 'visual.yml'
    Invoke-ReleaseCheck 'sync-version.ps1' @('-Check', '-ReleaseTag', $tag)
    Invoke-ReleaseCheck 'verify-reference-stubs.ps1' @('-Configuration', 'Release')
    Invoke-ReleaseCheck 'verify-worker-lock.ps1' @('-MetadataOnly', '-Baseline', $baseline)
    Invoke-ReleaseCheck 'check-private-data.ps1' @('-CommitRange', "$baseline..$ExpectedSha")

    $outputs = @(
        "sha=$ExpectedSha", "baseline=$baseline", "version=$version", "tag=$tag",
        'channel=beta', 'package_id=DeifinuDesktop'
    )
    [IO.File]::AppendAllText($OutputPath, ($outputs -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
    Write-Host "Validated $tag at $ExpectedSha."
} finally {
    Pop-Location
}
