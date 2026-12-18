# Compares the released worker files independently of the product version.
# -Update intentionally recomputes worker.lock from verified worker folders.
# -MetadataOnly validates the lock and optional baseline without running the worker.
[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()][string[]]$WorkerDirectory,
    [string]$Baseline,
    [switch]$MetadataOnly,
    [switch]$Update
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
$lockPath = Join-Path $repoRoot 'worker.lock'
$workerExe = 'Deifinu.Worker.exe'
# The worker ping omits the informational version's +metadata suffix.
$versionPattern = '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?\z'
$homePathPattern = '(?i)(?:[a-z]:|\\\\[^\\/\x00\r\n]{1,253}(?:[\\/][^\\/\x00\r\n]{1,128})?)[\\/](?:Users|Documents and Settings)[\\/]'

if ($MetadataOnly -and ($Update -or $PSBoundParameters.ContainsKey('WorkerDirectory'))) {
    throw '-MetadataOnly cannot be combined with -Update or -WorkerDirectory.'
}

if (-not $WorkerDirectory) {
    $WorkerDirectory = @(
        (Join-Path $repoRoot 'src/Deifinu.App/bin/Release/net10.0-windows/worker'),
        (Join-Path $repoRoot 'src/Deifinu.Cli/bin/Release/net10.0-windows/worker')
    )
}

function Convert-WorkerVersion([string]$Version, [string]$Source) {
    if ($Version -cmatch $versionPattern) {
        try {
            return [System.Management.Automation.SemanticVersion]::new($Version)
        } catch {
            throw "$Source contains an invalid worker version."
        }
    }
    throw "$Source contains an invalid worker version."
}

function Read-WorkerLock([string]$Json, [string]$Source) {
    try {
        $lock = ConvertFrom-Json -InputObject $Json -AsHashtable
    } catch {
        throw "$Source is not valid JSON."
    }
    if ($lock -isnot [System.Collections.IDictionary] -or $lock.Count -ne 2 -or
        $lock.Keys -cnotcontains 'workerVersion' -or $lock.Keys -cnotcontains 'files' -or
        $lock.workerVersion -isnot [string] -or $lock.files -isnot [array]) {
        throw "$Source must contain a worker version and a file array."
    }
    $null = Convert-WorkerVersion $lock.workerVersion $Source
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $previous = ''
    foreach ($entry in $lock.files) {
        if ($entry -isnot [System.Collections.IDictionary] -or $entry.Count -ne 2 -or
            $entry.Keys -cnotcontains 'path' -or $entry.Keys -cnotcontains 'sha256' -or
            $entry.path -isnot [string] -or $entry.sha256 -isnot [string] -or
            $entry.path -match '\A/|/\z|//|(^|/)\.{1,2}(/|$)|[\\:<>"|?*\x00-\x1f]' -or
            $entry.sha256 -cnotmatch '\A[0-9a-f]{64}\z' -or
            [StringComparer]::Ordinal.Compare($previous, $entry.path) -ge 0 -or
            -not $seen.Add($entry.path)) {
            throw "$Source must contain unique, ordinally sorted relative paths and lowercase SHA-256 hashes."
        }
        $previous = $entry.path
    }
    if (-not ($seen.Contains($workerExe) -and $lock.files.path -ccontains $workerExe)) {
        throw "$Source does not include $workerExe."
    }
    return $lock
}

function Assert-NoUserPath([byte[]]$Bytes, [string]$Path) {
    $forms = @([Text.Encoding]::Latin1.GetString($Bytes), [Text.Encoding]::Unicode.GetString($Bytes))
    if ($Bytes.Length -gt 1) {
        $forms += [Text.Encoding]::Unicode.GetString($Bytes, 1, $Bytes.Length - 1)
    }
    foreach ($form in $forms) {
        if ($form -match $homePathPattern -or
            $form.Contains($repoRoot, [StringComparison]::OrdinalIgnoreCase) -or
            $form.Contains($repoRoot.Replace('\', '/'), [StringComparison]::OrdinalIgnoreCase)) {
            throw "Worker binary '$Path' contains an absolute build or user path."
        }
    }
}

function Get-WorkerFiles([string]$Directory) {
    $root = Get-Item -LiteralPath $Directory -Force
    if (-not $root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'A worker folder must be a regular directory.'
    }
    $hashes = [System.Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($item in Get-ChildItem -LiteralPath $root.FullName -Recurse -Force) {
        $path = [IO.Path]::GetRelativePath($root.FullName, $item.FullName).Replace('\', '/')
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Worker path '$path' is a filesystem link."
        }
        if ($item.PSIsContainer) { continue }
        if ($item.Extension -ieq '.pdb') { throw "Worker output includes debug symbols at '$path'." }

        $bytes = [IO.File]::ReadAllBytes($item.FullName)
        if ($item.Extension -in '.dll', '.exe') { Assert-NoUserPath $bytes $path }
        $digest = [Security.Cryptography.SHA256]::HashData($bytes)
        $hashes.Add($path, [Convert]::ToHexString($digest).ToLowerInvariant())
    }
    [string[]]$paths = $hashes.Keys
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    foreach ($path in $paths) {
        [ordered]@{ path = $path; sha256 = $hashes[$path] }
    }
}

function Get-WorkerDifference([array]$Expected, [array]$Actual) {
    $common = [Math]::Min($Expected.Count, $Actual.Count)
    for ($index = 0; $index -lt $common; $index++) {
        $before = $Expected[$index]
        $after = $Actual[$index]
        $comparison = [StringComparer]::Ordinal.Compare($before.path, $after.path)
        if ($comparison -lt 0) { return "missing '$($before.path)'" }
        if ($comparison -gt 0) { return "unexpected '$($after.path)'" }
        if ($before.sha256 -cne $after.sha256) { return "SHA-256 mismatch for '$($before.path)'" }
    }
    if ($Expected.Count -gt $common) { return "missing '$($Expected[$common].path)'" }
    if ($Actual.Count -gt $common) { return "unexpected '$($Actual[$common].path)'" }
}

function Assert-WorkerBaseline([string]$Revision, [System.Collections.IDictionary]$Current) {
    if ($Revision -notmatch '\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z' -or $Revision -match '\A0+\z') {
        throw 'The worker lock baseline must be a full Git commit SHA.'
    }
    $shallow = & git -C $repoRoot rev-parse --is-shallow-repository
    if ($LASTEXITCODE -ne 0 -or $shallow -ne 'false') {
        throw 'Full Git history is required for worker lock baseline verification.'
    }
    & git -C $repoRoot cat-file -e "$Revision^{commit}" 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'The expected worker lock baseline commit is unavailable.' }

    $entry = & git -C $repoRoot ls-tree $Revision -- worker.lock
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the worker lock baseline tree.' }
    if (-not $entry) {
        $priorLock = & git -C $repoRoot log -1 --full-history --format=%H $Revision -- worker.lock
        if ($LASTEXITCODE -ne 0) { throw 'Could not check the worker lock history.' }
        if ($priorLock) { throw 'A worker lock existed before this baseline. It cannot be initialized again.' }
        Write-Host 'The baseline predates the first worker lock.'
        return
    }
    if ($entry -notmatch '\A100(?:644|755) blob ') { throw 'The baseline worker.lock is not a regular Git file.' }
    $previousJson = & git -C $repoRoot show "${Revision}:worker.lock"
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the baseline worker lock.' }

    $previous = Read-WorkerLock ($previousJson -join [char]10) 'Baseline worker.lock'
    $currentVersion = Convert-WorkerVersion $Current.workerVersion 'Worker lock'
    $baselineVersion = Convert-WorkerVersion $previous.workerVersion 'Baseline worker.lock'
    $precedence = $currentVersion.CompareTo($baselineVersion)
    if ($precedence -lt 0) {
        throw "WorkerVersion decreased from '$($previous.workerVersion)' to '$($Current.workerVersion)'."
    }
    if ($precedence -eq 0) {
        $difference = Get-WorkerDifference $previous.files $Current.files
        if ($difference) { throw "Worker files changed without a higher WorkerVersion ($difference)." }
    }
}

function Assert-RunningWorkerVersion([string]$Directory, [string]$Version) {
    $startInfo = [Diagnostics.ProcessStartInfo]::new()
    $startInfo.WorkingDirectory = (Get-Item -LiteralPath $Directory).FullName
    $startInfo.FileName = Join-Path $startInfo.WorkingDirectory $workerExe
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.CreateNoWindow = $true
    $worker = [Diagnostics.Process]::Start($startInfo)
    try {
        $output = $worker.StandardOutput.ReadToEndAsync()
        $errors = $worker.StandardError.ReadToEndAsync()
        $worker.StandardInput.WriteLine('{"id":"worker-lock","method":"ping","params":null}')
        $worker.StandardInput.Close()
        if (-not $worker.WaitForExit(15000)) { throw 'Worker lock ping timed out.' }
        if ($worker.ExitCode -ne 0) { throw "Worker lock ping exited with code $($worker.ExitCode)." }
        # Drain both pipes, and keep raw worker errors out of CI output.
        $null = $errors.GetAwaiter().GetResult()
        try {
            $reply = ConvertFrom-Json -AsHashtable -InputObject ($output.GetAwaiter().GetResult())
        } catch {
            throw 'Worker lock ping returned invalid JSON.'
        }
        if ($reply -isnot [System.Collections.IDictionary] -or
            $reply.id -isnot [string] -or $reply.id -cne 'worker-lock' -or
            $reply.ok -isnot [bool] -or -not $reply.ok -or
            $reply.result -isnot [System.Collections.IDictionary] -or
            $reply.result.workerVersion -isnot [string] -or $reply.result.workerVersion -cne $Version) {
            throw "Running worker did not report WorkerVersion '$Version'."
        }
    } finally {
        if (-not $worker.HasExited) { $worker.Kill($true) }
        $worker.Dispose()
    }
}

$versionProps = [xml](Get-Content -LiteralPath (Join-Path $repoRoot 'Version.props') -Raw)
$workerVersion = $versionProps.Project.PropertyGroup.WorkerVersion
$null = Convert-WorkerVersion $workerVersion 'Version.props'

$lockItem = Get-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
if ($lockItem -and ($lockItem.PSIsContainer -or ($lockItem.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
    throw 'worker.lock must be a regular file.'
}
if ($Update) {
    $current = [ordered]@{ workerVersion = $workerVersion; files = @(Get-WorkerFiles $WorkerDirectory[0]) }
} else {
    $current = Read-WorkerLock (Get-Content -LiteralPath $lockPath -Raw) 'worker.lock'
    if ($current.workerVersion -cne $workerVersion) {
        throw 'worker.lock WorkerVersion does not match Version.props.'
    }
}
if ($PSBoundParameters.ContainsKey('Baseline')) { Assert-WorkerBaseline $Baseline $current }

if ($MetadataOnly) {
    Write-Host "Verified worker.lock metadata for $($current.files.Count) files at version $workerVersion."
    return
}

for ($index = 0; $index -lt $WorkerDirectory.Count; $index++) {
    if (-not $Update -or $index -ne 0) {
        $actual = @(Get-WorkerFiles $WorkerDirectory[$index])
        $difference = Get-WorkerDifference $current.files $actual
        if ($difference) { throw "Worker folder $($index + 1) does not match worker.lock ($difference)." }
    }
    Assert-RunningWorkerVersion $WorkerDirectory[$index] $workerVersion
}

if ($Update) {
    $tempPath = Join-Path $repoRoot ('.worker.lock.' + [Guid]::NewGuid().ToString('N'))
    try {
        $json = ($current | ConvertTo-Json -Depth 4).Replace([string][char]13, '') + [char]10
        $null = Read-WorkerLock $json 'Generated worker.lock'
        [IO.File]::WriteAllText($tempPath, $json)
        [IO.File]::Move($tempPath, $lockPath, $true)
    } finally {
        [IO.File]::Delete($tempPath)
    }
}
Write-Host "Verified $($current.files.Count) worker files in $($WorkerDirectory.Count) folder(s) at version $workerVersion."
