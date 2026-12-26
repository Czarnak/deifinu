[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$NativeReport,
    [Parameter(Mandatory)][string]$WebReport
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$cases = Import-PowerShellDataFile -LiteralPath (Join-Path $PSScriptRoot 'producer-cases.psd1')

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
        if ($status -isnot [string] -or $status -cne $Passed) {
            throw "$Suite producer case '$name' did not pass ($status)."
        }
    }
    if ($remaining.Count) { throw "$Suite producer cases missing: $($remaining -join ', ')." }
    Write-Verbose "$Suite producer report confirmed $($Rows.Count) passing cases."
}

[xml]$native = Get-Content -LiteralPath $NativeReport -Raw
$web = Get-Content -LiteralPath $WebReport -Raw | ConvertFrom-Json
if ($native.TestRun.ResultSummary.outcome -cne 'Completed') { throw 'Native producer run did not complete successfully.' }
if ($web.success -isnot [bool] -or -not $web.success -or $web.testResults.Count -ne 1 -or
    $web.testResults[0].status -cne 'passed') { throw 'Web producer run did not pass its dedicated suite.' }
Assert-ProducerResults Native @($native.TestRun.Results.UnitTestResult) testName outcome Passed
Assert-ProducerResults Web @($web.testResults[0].assertionResults) title status passed
