[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$NativeReport,
    [Parameter(Mandatory)][string]$WebReport,
    [switch]$ProjectCrossClient,
    [switch]$ImportVerification
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$cases = Import-PowerShellDataFile -LiteralPath (Join-Path $PSScriptRoot 'producer-cases.psd1')
$webSuite = 'Web'
if ($ImportVerification) {
    if ($ProjectCrossClient) { throw 'Select only one contract suite.' }
    $webSuite = 'ImportVerification'
    $cases[$webSuite] = @(
        'checks desktop preflight and seeded readback verdicts in both directions'
        'matches public tia verify screen pairs to desktop readback in both directions'
        'matches public tia verify handoffs to desktop readback in both directions'
    )
}
if ($ProjectCrossClient) {
    # A separate Vitest report, with the same row, summary and negative checks.
    $webSuite = 'ProjectCrossClient'
    $cases[$webSuite] = @(
        'keeps viewer bundles distinct from editable ZIPs through copy, rename and deletion'
        'rejects stale CLI undo after a browser folder edit'
    )
}

function Assert-ProducerResults {
    param([string]$Suite, [object[]]$Rows, [string]$NameField, [string]$StatusField, [string]$Passed)

    $remaining = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($name in $cases[$Suite]) {
        if (-not $remaining.Add($name)) { throw "$Suite inventory repeats '$name'." }
    }
    if ($remaining.Count -eq 0) { throw "$Suite inventory is empty." }
    foreach ($row in $Rows) {
        $name = $row.$NameField
        $status = $row.$StatusField
        if ($name -isnot [string] -or -not $remaining.Remove($name)) {
            throw "$Suite producer result is unexpected or repeated: '$name'."
        }
        if (-not [object]::Equals($status, $Passed)) {
            throw "$Suite producer case '$name' did not pass ($status)."
        }
    }
    if ($remaining.Count) { throw "$Suite producer cases missing: $($remaining -join ', ')." }
    Write-Verbose "$Suite producer report confirmed $($Rows.Count) passing cases."
}

[xml]$native = Get-Content -LiteralPath $NativeReport -Raw
$web = Get-Content -LiteralPath $WebReport -Raw | ConvertFrom-Json -NoEnumerate
if (-not [object]::Equals($native.TestRun.ResultSummary.outcome, 'Completed')) {
    throw 'Native producer run did not complete successfully.'
}
$results = $native.TestRun.Results
if ($results.SelectSingleNode('./*[local-name()!="UnitTestResult"] | .//*[local-name()="InnerResults"]')) {
    throw 'Expected a flat list of native producer test results.'
}
if ($web -is [array] -or -not [object]::Equals($web.success, $true) -or $web.testResults -isnot [array] -or
    $web.testResults.Count -ne 1 -or -not [object]::Equals($web.testResults[0].status, 'passed')) {
    throw 'Web producer run did not pass its dedicated suite.'
}
Assert-ProducerResults Native @($results.UnitTestResult) testName outcome Passed
Assert-ProducerResults $webSuite @($web.testResults[0].assertionResults) title status passed

$counters = $native.TestRun.ResultSummary.Counters
$nativeCount = [string]$cases.Native.Count
if ($counters.total -ne $nativeCount -or $counters.executed -ne $nativeCount -or $counters.passed -ne $nativeCount) {
    throw 'Native producer summary disagrees with the verified results.'
}
$webCount = [long]$cases[$webSuite].Count
if (-not [object]::Equals($web.numTotalTests, $webCount) -or -not [object]::Equals($web.numPassedTests, $webCount)) {
    throw 'Web producer summary disagrees with the verified results.'
}
