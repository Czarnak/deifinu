# Run from the repository root after the Release solution and Rust builds.
# Keep executables and raw streams out of TestResults and the uploaded reports.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BuildDirectory,
    [Parameter(Mandatory)][string]$ReportDirectory,
    [string]$WorkDirectory
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-StrictMode -Version Latest

$root = (Resolve-Path "$PSScriptRoot/../..").Path
if ($PWD.Path -ne $root) { throw 'Run this script from the repository root.' }
$revision = git rev-parse HEAD
$identity = Join-Path $PSScriptRoot 'cli/identity.mjs'
$project = 'tests/Deifinu.Tests/Deifinu.Tests.csproj'
$results = (New-Item -ItemType Directory -Path $ReportDirectory).FullName
$work = if ($WorkDirectory) {
    (New-Item -ItemType Directory -Path $WorkDirectory).FullName
} else {
    [IO.Directory]::CreateTempSubdirectory('deifinu-contracts-').FullName
}
$original = @{
    reference = (Resolve-Path 'src/Deifinu.Cli/bin/Release/net10.0-windows/deifinu-cli.exe').Path
    candidate = (Resolve-Path 'target/release/deifinu-cli.exe').Path
}
$roles = @('reference', 'candidate')
$reports = @(
    'commands.json', 'faceplates.json', 'cli-process.trx', 'native-desktop-producer.trx',
    'producer-contract.json', 'project-cross-client.json', 'import-verification.json',
    'runner-host.json', 'process-host.json', 'web-host.json', 'project-host.json', 'import-host.json'
)
$hosts = @{}
$builds = @{}
foreach ($role in $roles) {
    $builds[$role] = Join-Path $results "$role-build.json"
    Copy-Item -LiteralPath "$BuildDirectory/$role-build.json" -Destination $builds[$role]
    $build = Get-Content -Raw -LiteralPath $builds[$role] | ConvertFrom-Json
    if ($build.revision -cne $revision -or $build.role -cne $role -or
        $build.exe.path -ne $original[$role] -or $build.exe.sha256 -ne (Get-FileHash $original[$role]).Hash) {
        throw "Stale or incorrect $role build manifest."
    }
    if ($role -eq 'reference') {
        $assembly = [IO.Path]::ChangeExtension($original[$role], '.dll')
        if ($build.assembly.path -ne $assembly -or $build.assembly.sha256 -ne (Get-FileHash $assembly).Hash) {
            throw 'The reference assembly changed after the build.'
        }
    } elseif ($null -ne $build.assembly) {
        throw 'Unexpected candidate assembly.'
    }
}
foreach ($role in $roles) {
    $current = (New-Item -ItemType Directory -Path "$work/$role/current").FullName
    New-Item -ItemType File -Path "$work/$role/.portable" | Out-Null
    if ($role -eq 'reference') {
        # The apphost needs its managed assembly, dependency metadata and V8.
        # Neither portable installation is given a Siemens worker.
        $source = Split-Path $original[$role]
        Get-ChildItem -LiteralPath $source -File |
            Where-Object { $_.Extension -eq '.dll' -or $_.Name -like 'deifinu-cli.*' } |
            Copy-Item -Destination $current
        Copy-Item -LiteralPath "$source/runtimes" -Recurse -Destination $current
    } else {
        Copy-Item -LiteralPath $original[$role] -Destination $current
    }
    $hosts[$role] = Join-Path $current 'deifinu-cli.exe'
    foreach ($file in @('deifinu-cli.exe', 'deifinu-cli.dll')) {
        if ($role -eq 'candidate' -and $file -eq 'deifinu-cli.dll') { continue }
        $source = Join-Path (Split-Path $original[$role]) $file
        if ((Get-FileHash -LiteralPath "$current/$file").Hash -ne (Get-FileHash -LiteralPath $source).Hash) {
            throw "Staged $role $file differs from the build."
        }
    }
}

Write-Host "Running paired offline commands in $work"
$runner = Join-Path $PSScriptRoot 'cli/run.mjs'
node $runner --reference $hosts.reference --candidate $hosts.candidate --out "$work/commands"
node $runner --reference $hosts.reference --candidate $hosts.candidate --out "$work/faceplates" --faceplates
foreach ($suite in @('commands', 'faceplates')) {
    Copy-Item -LiteralPath "$work/$suite/targets.json" -Destination "$results/$suite-targets.json"
}
if ((Get-FileHash "$results/commands-targets.json").Hash -ne (Get-FileHash "$results/faceplates-targets.json").Hash) {
    throw 'The command and faceplate runners used different executables.'
}
$targets = Get-Content -Raw -LiteralPath "$results/commands-targets.json" | ConvertFrom-Json -AsHashtable

$previous = $env:DEIFINU_CONTRACT_CLI
$required = $env:DEIFINU_REQUIRE_PRODUCER_CONTRACT
$previousReport = $env:DEIFINU_CONTRACT_HOST_REPORT
try {
    foreach ($role in $roles) {
        $dir = (New-Item -ItemType Directory -Path "$results/$role").FullName
        $env:DEIFINU_CONTRACT_CLI = $hosts[$role]
        $env:DEIFINU_REQUIRE_PRODUCER_CONTRACT = '1'
        $env:DEIFINU_CONTRACT_HOST_REPORT = $null
        $target = $targets[$role]
        @{
            path = $target.file
            sha256 = $target.hash
            assemblySha256 = $target.files['deifinu-cli.dll']
        } | ConvertTo-Json | Set-Content -LiteralPath "$dir/runner-host.json" -Encoding utf8NoBOM
        $other = $role -eq 'reference' ? 'candidate' : 'reference'
        Copy-Item -LiteralPath "$work/commands/small-0-$role.json" -Destination "$dir/commands.json"
        Copy-Item -LiteralPath "$work/faceplates/$role-to-$other.json" -Destination "$dir/faceplates.json"
        $roleReports = $reports
        $mode = @()
        if ($role -eq 'candidate') {
            # No project reference, managed CLI, or V8 in this test build.
            $mode = @('/p:ManagedCliReference=false', '/p:UseTiaPortalReferenceStubs=true')
            dotnet build $project -c Release @mode -m:1
            $output = 'tests/Deifinu.Tests/bin/Independent/Release/net10.0-windows'
            if (!(Test-Path -LiteralPath "$output/Deifinu.Tests.dll") -or
                (Get-ChildItem -LiteralPath $output -Recurse -File |
                    Where-Object { $_.Name -match '^(deifinu-cli\.|ClearScript)' })) {
                throw 'Expected independent test output without the managed CLI and V8.'
            }
            $roleReports += @('independent.trx', 'independent-host.json')
            $env:DEIFINU_CONTRACT_HOST_REPORT = "$dir/independent-host.json"
            dotnet test $project -c Release --no-build @mode --logger 'trx;LogFileName=independent.trx' --results-directory $dir
            [xml]$full = Get-Content -Raw -LiteralPath "$dir/independent.trx"
            $summary = $full.TestRun.ResultSummary
            $count = @($full.TestRun.Results.UnitTestResult).Count
            if ($summary.outcome -cne 'Completed' -or !$count -or
                $summary.Counters.total -ne [string]$count -or $summary.Counters.passed -ne [string]$count) {
                throw 'Expected a complete independent test rehearsal.'
            }
        }
        $env:DEIFINU_CONTRACT_HOST_REPORT = "$dir/process-host.json"
        dotnet test $project -c Release --no-build @mode --filter 'CliContract=Process' --logger 'trx;LogFileName=cli-process.trx' --results-directory $dir
        & "$PSScriptRoot/Test-CliProcessReportChecks.ps1" -Path "$dir/cli-process.trx"
        $env:DEIFINU_CONTRACT_HOST_REPORT = $null
        dotnet test $project -c Release --no-build @mode --filter 'FullyQualifiedName~NativeRdfDesktopContractTests' --logger 'trx;LogFileName=native-desktop-producer.trx' --results-directory $dir
        $env:DEIFINU_CONTRACT_HOST_REPORT = "$dir/web-host.json"
        npm --prefix web test -- test/producerBundle.contract.test.ts --reporter=default --reporter=json "--outputFile=$dir/producer-contract.json"
        & "$PSScriptRoot/Test-ProducerReportChecks.ps1" -ReportDirectory $dir
        $env:DEIFINU_CONTRACT_HOST_REPORT = "$dir/project-host.json"
        npm --prefix web test -- test/projectCrossClient.test.ts --reporter=default --reporter=json "--outputFile=$dir/project-cross-client.json"
        & "$PSScriptRoot/Test-ProducerReportChecks.ps1" -ReportDirectory $dir -ProjectCrossClient
        $env:DEIFINU_CONTRACT_HOST_REPORT = "$dir/import-host.json"
        npm --prefix web test -- test/importVerificationParity.test.ts --reporter=default --reporter=json "--outputFile=$dir/import-verification.json"
        & "$PSScriptRoot/Test-ProducerReportChecks.ps1" -ReportDirectory $dir -ImportVerification
        foreach ($suite in @('project', 'import')) {
            if ((Get-FileHash "$dir/$suite-host.json").Hash -ne (Get-FileHash "$dir/web-host.json").Hash) {
                throw "The $suite suite used a different CLI from the web producer."
            }
        }
        if (Test-Path -LiteralPath "$work/$role/data/worker") { throw 'An offline contract initialized a worker cache.' }
        $files = foreach ($name in $roleReports) { '--report'; Join-Path $dir $name }
        node $identity bind --role $role --revision $revision --exe $hosts[$role] --build $builds[$role] --out "$results/$role.json" @files
    }
    $inventory = foreach ($name in $reports) { '--report'; $name }
    node $identity verify --revision $revision --reference "$results/reference.json" --candidate "$results/candidate.json" --reference-build $builds.reference --candidate-build $builds.candidate @inventory
}
finally {
    $env:DEIFINU_CONTRACT_CLI = $previous
    $env:DEIFINU_REQUIRE_PRODUCER_CONTRACT = $required
    $env:DEIFINU_CONTRACT_HOST_REPORT = $previousReport
}
