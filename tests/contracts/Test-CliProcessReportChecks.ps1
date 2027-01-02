# Validate the original report, then exercise the checker on private copies.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Path)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$verify = Join-Path $PSScriptRoot 'Test-CliProcessReport.ps1'
& $verify -Path $Path
[xml]$original = Get-Content -LiteralPath $Path -Raw

function Assert-CliMutationRejected([string]$Change, [string]$Reason, [scriptblock]$Mutate) {
    $copy = $original.CloneNode($true)
    $run = $copy.TestRun
    $results = $run.Results
    $first = $results.UnitTestResult[0]
    $second = $results.UnitTestResult[1]
    $counters = $run.ResultSummary.Counters
    & $Mutate
    $copy.Save($modified)
    try { & $verify -Path $modified }
    catch {
        if (!$_.Exception.Message.Contains($Reason, [StringComparison]::Ordinal)) { throw }
        Write-Verbose "CLI process checker rejected $Change."
        return
    }
    throw "CLI process checker accepted $Change."
}

$temp = [IO.Directory]::CreateTempSubdirectory('deifinu-process-checks-')
$modified = Join-Path $temp.FullName 'modified.trx'
try {
    # Two hosts could omit the same case while each TRX still agrees internally.
    Assert-CliMutationRejected 'an omitted case' 'Missing CLI process cases' {
        $id = $first.GetAttribute('testId')
        $definition = $run.TestDefinitions.SelectSingleNode("./*[@id='$id']")
        $entry = $run.TestEntries.SelectSingleNode("./*[@testId='$id']")
        [void]$run.TestDefinitions.RemoveChild($definition)
        [void]$run.TestEntries.RemoveChild($entry)
        [void]$results.RemoveChild($first)
        foreach ($key in 'total', 'executed', 'passed') {
            $counters.SetAttribute($key, [string]$results.UnitTestResult.Count)
        }
    }
    Assert-CliMutationRejected 'a duplicated name' 'Unexpected or repeated' {
        $second.SetAttribute('testName', $first.GetAttribute('testName'))
    }
    Assert-CliMutationRejected 'a renamed case' 'Unexpected or repeated' {
        $first.SetAttribute('testName', $first.GetAttribute('testName').ToLowerInvariant())
    }
    foreach ($outcome in 'Failed', 'Skipped', 'NotExecuted') {
        Assert-CliMutationRejected "a result marked $outcome" 'did not pass' {
            $first.SetAttribute('outcome', $outcome)
        }
    }
    Assert-CliMutationRejected 'a passed case also listed as skipped' 'Unexpected or repeated' {
        $skipped = $first.CloneNode($true)
        $skipped.SetAttribute('outcome', 'NotExecuted')
        [void]$results.AppendChild($skipped)
    }
    Assert-CliMutationRejected 'an aggregate containing hidden results' 'flat list' {
        $inner = $copy.CreateElement('InnerResults', $run.NamespaceURI)
        [void]$inner.AppendChild($second.CloneNode($true))
        [void]$first.AppendChild($inner)
    }
    Assert-CliMutationRejected 'an unexecuted pass' 'invalid execution duration' {
        $first.SetAttribute('duration', '00:00:00')
    }
    Assert-CliMutationRejected 'an incomplete run' 'did not complete' {
        $run.ResultSummary.SetAttribute('outcome', 'Aborted')
    }
    foreach ($counter in 'total', 'executed', 'passed', 'failed', 'notExecuted') {
        Assert-CliMutationRejected "an incorrect $counter count" "counter '$counter'" {
            $counters.SetAttribute($counter, [string]([int]$counters.GetAttribute($counter) + 1))
        }
    }
    foreach ($key in 'testId', 'executionId') {
        Assert-CliMutationRejected "a repeated $key" 'Repeated CLI process test or execution ID' {
            $second.SetAttribute($key, $first.GetAttribute($key))
        }
    }
    Assert-CliMutationRejected 'a missing execution ID' 'Invalid TRX executionId' {
        $first.RemoveAttribute('executionId')
    }
    Assert-CliMutationRejected 'an omitted definition' 'Missing CLI process definition' {
        [void]$run.TestDefinitions.RemoveChild($run.TestDefinitions.UnitTest[0])
    }
    Assert-CliMutationRejected 'a substituted method' 'Mismatched or repeated CLI process definition' {
        $run.TestDefinitions.UnitTest[0].TestMethod.SetAttribute('name', 'SubstitutedMethod')
    }
    Assert-CliMutationRejected 'an omitted execution entry' 'Missing CLI process entry' {
        [void]$run.TestEntries.RemoveChild($run.TestEntries.TestEntry[0])
    }
    Assert-CliMutationRejected 'an extra execution entry' 'Mismatched or repeated CLI process entry' {
        [void]$run.TestEntries.AppendChild($run.TestEntries.TestEntry[0].CloneNode($true))
    }
}
finally {
    [IO.File]::Delete($modified)
    $temp.Delete()
}
