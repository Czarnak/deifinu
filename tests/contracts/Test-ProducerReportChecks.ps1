# Exercise the CI check against copies of the actual producer reports. Never alter the originals.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$ReportDirectory, [switch]$ProjectCrossClient, [switch]$ImportVerification)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$verify = Join-Path $PSScriptRoot 'Test-ProducerReports.ps1'
$native = Join-Path $ReportDirectory 'native-desktop-producer.trx'
$web = Join-Path $ReportDirectory ($ProjectCrossClient ? 'project-cross-client.json' : 'producer-contract.json')
if ($ImportVerification) { $web = Join-Path $ReportDirectory 'import-verification.json' }
$suiteOptions = @{ ProjectCrossClient = $ProjectCrossClient; ImportVerification = $ImportVerification }
& $verify -NativeReport $native -WebReport $web @suiteOptions -Verbose

function Assert-ReportRejected([string]$Suite, [string]$Change, [string]$File, [string]$Reason) {
    $reports = @{NativeReport = $native; WebReport = $web}
    $reports["${Suite}Report"] = $File
    try { & $verify @reports @suiteOptions }
    catch {
        if ($Reason -and $_.Exception.Message -notlike "*$Reason*") { throw }
        return
    }
    throw "$Suite producer check accepted an invalid report ($Change)."
}

$temp = [IO.Directory]::CreateTempSubdirectory('deifinu-producer-check-')
try {
    $trx = Join-Path $temp.FullName 'modified.trx'
    $json = Join-Path $temp.FullName 'modified.json'
    $cases = @{
        missing = 'missing'
        duplicate = 'repeated'
        skipped = 'did not pass'
        failed = 'did not pass'
        added = 'unexpected'
        passAndSkip = 'repeated'
    }
    foreach ($change in $cases.Keys) {
        [xml]$xml = Get-Content -LiteralPath $native -Raw
        $results = $xml.TestRun.Results
        $test = $results.UnitTestResult[-1]
        $copy = $test.CloneNode($true)
        $report = Get-Content -LiteralPath $web -Raw | ConvertFrom-Json
        $suite = $report.testResults[0]
        $rows = $suite.assertionResults
        $extra = $rows[-1].PSObject.Copy()
        switch ($change) {
            missing {
                [void]$results.RemoveChild($test)
                $suite.assertionResults = $rows[0..($rows.Count - 2)]
            }
            skipped { $test.outcome = 'NotExecuted'; $rows[-1].status = 'skipped' }
            failed { $test.outcome = 'Failed'; $rows[-1].status = 'failed' }
            default {
                if ($change -eq 'added') { $copy.testName = 'Unexpected'; $extra.title = 'Unexpected' }
                if ($change -eq 'passAndSkip') { $copy.outcome = 'NotExecuted'; $extra.status = 'skipped' }
                [void]$results.AppendChild($copy)
                $suite.assertionResults += $extra
            }
        }
        $xml.Save($trx)
        $report | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $json
        Assert-ReportRejected Native $change $trx $cases[$change]
        Assert-ReportRejected Web $change $json $cases[$change]
    }
    foreach ($content in @('', 'unreadable')) {
        [IO.File]::WriteAllText($trx, $content)
        [IO.File]::WriteAllText($json, $content)
        Assert-ReportRejected Native invalid $trx ''
        Assert-ReportRejected Web invalid $json ''
    }
    [xml]$xml = Get-Content -LiteralPath $native -Raw
    $nested = $xml.CreateElement('InnerResults', $xml.DocumentElement.NamespaceURI)
    [void]$nested.AppendChild($xml.TestRun.Results.UnitTestResult[0].CloneNode($true))
    [void]$xml.TestRun.Results.UnitTestResult[0].AppendChild($nested)
    $xml.Save($trx)
    Assert-ReportRejected Native nested $trx 'flat list'
    # A truncated report can still have exactly the expected rows.
    [xml]$xml = Get-Content -LiteralPath $native -Raw
    $counters = $xml.TestRun.ResultSummary.Counters
    $counters.total = [string]([int]$counters.total + 1)
    $counters.notExecuted = '1'
    $xml.Save($trx)
    Assert-ReportRejected Native incomplete $trx 'summary'
    $report = Get-Content -LiteralPath $web -Raw | ConvertFrom-Json
    $report.numTotalTests++
    $report.numPendingTests++
    $report | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $json
    Assert-ReportRejected Web incomplete $json 'summary'

    $report = Get-Content -LiteralPath $web -Raw | ConvertFrom-Json
    $suite = $report.testResults[0]
    $report.testResults = $suite
    $report | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $json
    Assert-ReportRejected Web malformed $json 'dedicated suite'
    $report.testResults = @($suite)
    $suite.status = $true
    $report | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $json
    Assert-ReportRejected Web malformed $json 'dedicated suite'
    Write-Host 'The producer checks rejected all altered reports.'
}
finally {
    $temp.Delete($true)
}
