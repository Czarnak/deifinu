[CmdletBinding()]
param([Parameter(Mandatory)][string]$Path)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Each executable must independently pass the reviewed set of expanded xUnit cases.
$inventoryPath = Join-Path $PSScriptRoot 'cli/process-cases.json'
$inventory = Get-Content -LiteralPath $inventoryPath -Raw | ConvertFrom-Json -NoEnumerate
if ($inventory -isnot [array] -or $inventory.Count -eq 0) {
    throw 'Expected a nonempty CLI process inventory.'
}
$remaining = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($name in $inventory) {
    if ($name -isnot [string] -or [string]::IsNullOrWhiteSpace($name) -or !$remaining.Add($name)) {
        throw 'Invalid or repeated CLI process inventory name.'
    }
}

$schema = 'http://microsoft.com/schemas/VisualStudio/TeamTest/2010'
function Get-TrxElement([Xml.XmlElement]$Parent, [string]$Name) {
    $nodes = $Parent.SelectNodes("./*[local-name()='$Name']")
    if ($nodes.Count -ne 1 -or $nodes[0].NamespaceURI -cne $schema) {
        throw "Expected one TRX $Name element."
    }
    return $nodes[0]
}

function Get-TrxId([Xml.XmlElement]$Element, [string]$Attribute) {
    $id = [guid]::Empty
    if (![guid]::TryParseExact($Element.GetAttribute($Attribute), 'D', [ref]$id) -or $id -eq [guid]::Empty) {
        throw "Invalid TRX $Attribute."
    }
    return $id
}

$settings = [Xml.XmlReaderSettings]::new()
$settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
$settings.XmlResolver = $null
$settings.MaxCharactersInDocument = 8MB
$reader = [Xml.XmlReader]::Create((Get-Item -LiteralPath $Path).FullName, $settings)
$report = [Xml.XmlDocument]::new()
try { $report.Load($reader) }
finally { $reader.Dispose() }

$run = $report.DocumentElement
if ($run.LocalName -cne 'TestRun' -or $run.NamespaceURI -cne $schema) {
    throw 'Expected a TRX test run.'
}
$summary = Get-TrxElement $run 'ResultSummary'
if ($summary.GetAttribute('outcome') -cne 'Completed') {
    throw 'The CLI process run did not complete successfully.'
}
$results = Get-TrxElement $run 'Results'
$rows = $results.SelectNodes('./*')
if ($results.SelectSingleNode('.//*[local-name()="InnerResults"]') -or
    $run.SelectNodes('.//*[local-name()="UnitTestResult"]').Count -ne $rows.Count) {
    throw 'Expected a flat list of CLI process results.'
}

$byTest = [Collections.Generic.Dictionary[guid,Xml.XmlElement]]::new()
$executions = [Collections.Generic.HashSet[guid]]::new()
foreach ($row in $rows) {
    if ($row.LocalName -cne 'UnitTestResult' -or $row.NamespaceURI -cne $schema) {
        throw 'Expected a flat list of CLI process results.'
    }
    $name = $row.GetAttribute('testName')
    if (!$remaining.Remove($name)) { throw 'Unexpected or repeated CLI process case.' }
    if ($row.GetAttribute('outcome') -cne 'Passed') { throw "CLI process case '$name' did not pass." }
    $duration = [TimeSpan]::Zero
    if (![TimeSpan]::TryParseExact($row.GetAttribute('duration'), 'c', [Globalization.CultureInfo]::InvariantCulture, [ref]$duration) -or
        $duration -le [TimeSpan]::Zero) {
        throw "Missing or invalid execution duration for $name."
    }
    $test = Get-TrxId $row 'testId'
    $execution = Get-TrxId $row 'executionId'
    if (!$byTest.TryAdd($test, $row) -or !$executions.Add($execution)) {
        throw 'Repeated CLI process test or execution ID.'
    }
}
if ($remaining.Count) { throw "Missing CLI process cases ($($remaining -join ', '))." }

$counters = Get-TrxElement $summary 'Counters'
foreach ($key in 'total', 'executed', 'passed') {
    if ($counters.GetAttribute($key) -cne [string]$inventory.Count) {
        throw "CLI process counter '$key' does not match the inventory."
    }
}
foreach ($key in 'failed', 'error', 'timeout', 'aborted', 'inconclusive', 'passedButRunAborted',
    'notRunnable', 'notExecuted', 'disconnected', 'warning', 'completed', 'inProgress', 'pending') {
    if ($counters.GetAttribute($key) -cne '0') { throw "CLI process counter '$key' must be zero." }
}

# Cross-check the three TRX tables. Every named pass needs its own definition
# and execution entry, even when several theory cases share a test method.
$definitions = Get-TrxElement $run 'TestDefinitions'
foreach ($definition in $definitions.SelectNodes('./*')) {
    $test = Get-TrxId $definition 'id'
    $execution = Get-TrxId (Get-TrxElement $definition 'Execution') 'id'
    $method = Get-TrxElement $definition 'TestMethod'
    $qualified = $method.GetAttribute('className') + '.' + $method.GetAttribute('name')
    $name = $definition.GetAttribute('name')
    if ($definition.LocalName -cne 'UnitTest' -or $definition.NamespaceURI -cne $schema -or
        !$byTest.ContainsKey($test) -or !$executions.Remove($execution) -or
        (Get-TrxId $byTest[$test] 'executionId') -ne $execution -or
        !$name.Equals($byTest[$test].GetAttribute('testName'), [StringComparison]::Ordinal) -or
        !$qualified.Equals($name.Split('(')[0], [StringComparison]::Ordinal)) {
        throw 'Mismatched or repeated CLI process definition.'
    }
}
if ($executions.Count) { throw 'Missing CLI process definition.' }

$entries = Get-TrxElement $run 'TestEntries'
foreach ($entry in $entries.SelectNodes('./*')) {
    $test = Get-TrxId $entry 'testId'
    if ($entry.LocalName -cne 'TestEntry' -or $entry.NamespaceURI -cne $schema -or
        !$byTest.ContainsKey($test) -or
        (Get-TrxId $entry 'executionId') -ne (Get-TrxId $byTest[$test] 'executionId') -or
        (Get-TrxId $entry 'testListId') -ne (Get-TrxId $byTest[$test] 'testListId')) {
        throw 'Mismatched or repeated CLI process entry.'
    }
    [void]$byTest.Remove($test)
}
if ($byTest.Count) { throw 'Missing CLI process entry.' }
Write-Verbose "CLI process report confirmed $($inventory.Count) executed and passing cases."
