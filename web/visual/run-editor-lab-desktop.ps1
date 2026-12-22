#requires -Version 7.3
# Use the isolated S0 build by default. -Workspace exercises the regular S1 viewer.
[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [switch]$SkipBuild,
    [switch]$Interactive,
    [switch]$Workspace,
    [switch]$Language,
    [ValidateSet('small','medium','large','stress')][string]$Scenario,
    [switch]$Smoke
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'The desktop editor comparison requires Windows and WebView2.' }
if ($Workspace -and $Interactive) { throw 'Use -Workspace with -OutputDirectory for the automated workspace checks.' }
if (($Language -or $Scenario) -and -not $Workspace) { throw 'Use -Workspace when checking language assistance.' }
if (-not $Interactive -and [string]::IsNullOrWhiteSpace($OutputDirectory)) {
    throw 'Supply -OutputDirectory for measurements or use -Interactive for manual evaluation.'
}

function Invoke-LabTool([string]$Tool, [string[]]$Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool $($Arguments -join ' ') failed (exit $LASTEXITCODE)." }
}

function Assert-LabViewer([string]$Root, [string]$Inventory) {
    $files = (Get-Content -LiteralPath $Inventory -Raw | ConvertFrom-Json).files
    $actual = @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force)
    if ($files.Count -ne $actual.Count) { throw 'Unexpected desktop viewer file count.' }
    foreach ($file in $actual) {
        $relative = [IO.Path]::GetRelativePath($Root, $file.FullName).Replace('\', '/')
        $expected = $files | Where-Object path -CEQ $relative
        if (-not $expected -or $file.Length -ne $expected.size -or
            (Get-FileHash -LiteralPath $file.FullName).Hash -ine $expected.sha256) {
            throw "Desktop viewer differs from the verified Web build at $relative."
        }
    }
}

function Get-LabPort([string]$Profile, [Diagnostics.Process]$App) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 45) {
        if ($App.HasExited) { throw "Desktop exited before WebView2 startup (exit $($App.ExitCode))." }
        $ports = @(Get-ChildItem -LiteralPath $Profile -Filter DevToolsActivePort -File -Recurse -ErrorAction SilentlyContinue)
        if ($ports.Count -gt 1) { throw 'Ambiguous WebView2 target in the new profile.' }
        if ($ports.Count -eq 1) {
            $port = Get-Content -LiteralPath $ports[0].FullName -TotalCount 1
            if ($port -match '^\d{1,5}$' -and [int]$port -gt 0 -and [int]$port -le 65535) { return $port }
        }
        Start-Sleep -Milliseconds 150
    }
    throw 'Timed out waiting for the isolated WebView2 debugger.'
}

function Start-LabDesktop([string]$Portable, [string]$Profile) {
    $start = [Diagnostics.ProcessStartInfo]::new((Join-Path $Portable 'current/Deifinu.exe'))
    $start.WorkingDirectory = $Portable
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    foreach ($name in 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER', 'WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER',
        'WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER') {
        [void]$start.Environment.Remove($name)
    }
    $start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = $Profile
    $flags = '--disable-background-networking --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE localhost"'
    if (-not $Interactive) {
        $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
        $flags += ' --remote-debugging-address=127.0.0.1 --remote-debugging-port=0'
    }
    $start.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = $flags
    return [Diagnostics.Process]::Start($start)
}

function Invoke-LabMeasurements([string]$Port, [string]$Destination) {
    $start = [Diagnostics.ProcessStartInfo]::new((Get-Command node.exe).Source)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $repo
    $scriptFile = if ($Workspace) { 'web/visual/script-editing.mjs' } else { 'web/visual/editor-lab.mjs' }
    foreach ($argument in $scriptFile, '--desktop', "http://127.0.0.1:$Port", '--output', $Destination) {
        $start.ArgumentList.Add($argument)
    }
    if ($Workspace) {
        foreach ($argument in '--app', $app.Id.ToString(), '--scratch', $scratch.FullName) {
            $start.ArgumentList.Add($argument)
        }
        if ($Language) { $start.ArgumentList.Add('--language') }
        if ($Scenario) {
            $start.ArgumentList.Add('--scenario')
            $start.ArgumentList.Add($Scenario)
        }
        if ($Smoke) { $start.ArgumentList.Add('--smoke') }
    }
    $runner = [Diagnostics.Process]::Start($start)
    try {
        if (-not $runner.WaitForExit(900000)) { throw 'Desktop editor measurements timed out after 15 minutes.' }
        if ($runner.ExitCode -ne 0) { throw "Desktop editor measurements failed (exit $($runner.ExitCode))." }
    } finally {
        if (-not $runner.HasExited) { $runner.Kill($true); $runner.WaitForExit() }
        $runner.Dispose()
    }
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
if (-not $Interactive) { $output = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($OutputDirectory) }
$scratch = [IO.Directory]::CreateTempSubdirectory('deifinu-lab-')
Push-Location -LiteralPath $repo
try {
    $lab = if ($Workspace) { 'web/dist' } else { 'web/dist-editor-lab' }
    $flags = if ($Workspace) { @() } else { @('--editor-lab') }
    $index = Get-Content -LiteralPath (Join-Path $lab 'index.html') -Raw
    if ($index.Contains('<meta name="deifinu-editor-lab" content="1">') -eq [bool]$Workspace) {
        throw "Build the correct viewer in $lab before running desktop measurements."
    }
    $inventory = Join-Path $scratch.FullName 'viewer.json'
    Invoke-LabTool node (@('scripts/generate-distribution-notices.mjs', 'web') + $flags)
    Invoke-LabTool node (@('web/scripts/verify-viewer.mjs') + $flags + @('--inventory', $inventory))
    if (-not $SkipBuild) {
        # Desktop notices inventory the ordinary native hosts and their embedded worker.
        Invoke-LabTool dotnet @('build', 'Deifinu.slnx', '-c', 'Release', '-m:1', '--disable-build-servers',
            '-p:UseTiaPortalReferenceStubs=true')
    }

    $current = $scratch.CreateSubdirectory('current').FullName
    $build = 'src/Deifinu.App/bin/Release/net10.0-windows'
    foreach ($item in Get-ChildItem -LiteralPath $build -Force) {
        # Leave the regular wwwroot, nested RID output and any user data in place.
        if ($item.PSIsContainer -and $item.Name -notin 'runtimes', 'worker') { continue }
        if (-not $item.PSIsContainer -and $item.Name -notmatch '\.(exe|dll|deps\.json|runtimeconfig\.json)$') { continue }
        Copy-Item -LiteralPath $item.FullName -Destination $current -Recurse
    }
    $viewer = Join-Path $current 'wwwroot'
    $source = if ($Workspace) { Join-Path $build 'wwwroot' } else { $lab }
    Copy-Item -LiteralPath $source -Destination $viewer -Recurse
    Invoke-LabTool node (@('scripts/generate-distribution-notices.mjs', 'desktop') + $flags + @('--output', $current))
    Assert-LabViewer $viewer $inventory
    [IO.File]::WriteAllText((Join-Path $scratch.FullName '.portable'), '')
    $data = $scratch.CreateSubdirectory('data')
    $profile = $data.CreateSubdirectory('WebView2').FullName
    $settings = '{"source":"none","localFolder":null,"checkAtStartup":false,"includePrereleases":false}'
    [IO.File]::WriteAllText((Join-Path $data.FullName 'update-preferences.json'), $settings)
    if (-not $Interactive) {
        [void][IO.Directory]::CreateDirectory($output)
        Copy-Item -LiteralPath $inventory -Destination (Join-Path $output 'desktop-viewer.json')
    }
    $app = Start-LabDesktop $scratch.FullName $profile
    try {
        if ($Interactive) {
            Write-Host 'Close the desktop editor lab window to finish this session.'
            $app.WaitForExit()
            if ($app.ExitCode -ne 0) { throw "Desktop exited with code $($app.ExitCode)." }
        } else {
            Invoke-LabMeasurements (Get-LabPort $profile $app) $output
        }
    } finally {
        if (-not $app.HasExited) {
            [void]$app.CloseMainWindow()
            if (-not $app.WaitForExit(7000)) { $app.Kill($true); $app.WaitForExit() }
        }
        $app.Dispose()
    }
} finally {
    Pop-Location
    # WebView2 can briefly retain profile locks after WPF exits. Only clean this invocation's new temp directory.
    $target = (Resolve-Path -LiteralPath $scratch.FullName).Path
    if ($target -ne $scratch.FullName -or [IO.Path]::GetDirectoryName($target) -ne
        [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath([IO.Path]::GetTempPath())) -or
        (Get-Item -LiteralPath $target -Force).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected editor lab scratch directory. Skipping cleanup of $target."
    }
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try {
            Remove-Item -LiteralPath $target -Recurse -Force
            break
        } catch {
            if ($attempt -eq 19) { Write-Warning "WebView2 retained files under $target." }
            Start-Sleep -Milliseconds 350
        }
    }
}
