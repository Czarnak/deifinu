# Installed worker identity for rc.5 and rc.6

Run this at the rc.5, rc.6, and rc.6 reinstall checkpoints in [lifecycle.md](lifecycle.md). Use one Windows account, the same installed location, and the same app mode for every observation. Save the PowerShell JSON output and the visible App or CLI result. Close unrelated Deifinu windows and commands normally. The collector reads the actual worker and parent executable images from Windows while both processes are live. It checks every cached worker file against the installed lock and checks the executable's pinned UTC timestamp.

## Capture one App check and one CLI check at each checkpoint

Use the first lifecycle PowerShell window, which has `$s14`, `$pwsh`, `$run`, and `$cli` already set. Open Deifinu when observing the App. Set the prefix for the version you are testing.

```powershell
$prefix = 'rc5' # use 'rc6' after updating and after reinstall
$suffix = ''   # use '-reinstall' after reinstall
$label = "$prefix-app$suffix"
& $pwsh -NoProfile -File (Join-Path $s14 'Get-WorkerEvidence.ps1') -Label $label |
    Out-File -LiteralPath (Join-Path $run "$label.json") -NoClobber
```

Wait for **Watching**. In the App, use **Check TIA integration** once. Record the panel outcome, including any no-TIA or unavailable status, and save it under the run directory. The explicit check may start the worker. Leave **Read from TIA Portal** untouched. Close Deifinu and ensure the explicit check has finished before observing the CLI.

```powershell
$label = "$prefix-cli$suffix"
& $pwsh -NoProfile -File (Join-Path $s14 'Get-WorkerEvidence.ps1') -Label $label |
    Out-File -LiteralPath (Join-Path $run "$label.json") -NoClobber
```

When the observer says **Watching**, switch to another ordinary PowerShell and run the installed CLI once. Replace the single assignment with the actual run directory printed in the first shell by `$run` and set the matching label. Expect a worker version and protocol line and exit code 0.

```powershell
$evidenceDirectory = Read-Host 'Paste the lifecycle run directory from the first shell'
$label = Read-Host 'Enter the collector label, for example rc5-cli'
if ($label -cnotin 'rc5-cli', 'rc6-cli', 'rc6-cli-reinstall') { throw 'Unexpected CLI label.' }
& (Join-Path $env:LOCALAPPDATA 'DeifinuDesktop\current\deifinu-cli.exe') worker ping 2>&1 |
    Out-File -LiteralPath (Join-Path $evidenceDirectory "$label-ping.txt") -NoClobber
$LASTEXITCODE
```

Allow the collector to finish. Confirm the JSON is present and includes the actual parent path. A short-lived worker may exit before a sample is obtained. Preserve an unsuccessful output with a diagnostic suffix inside the run directory, then retry with the observer open before the explicit check. If the retry still fails, report the worker identity as inconclusive.

After all six observations, run this in the first shell.

```powershell
$labels = 'rc5-app', 'rc5-cli', 'rc6-app', 'rc6-cli', 'rc6-app-reinstall', 'rc6-cli-reinstall'
$samples = foreach ($label in $labels) {
    $item = Get-Content -LiteralPath (Join-Path $run "$label.json") -Raw | ConvertFrom-Json
    if ($item.label -cne $label) { throw "Missing or misnamed worker observation: $label." }
    $item
}
$first = $samples[0]
foreach ($sample in $samples) {
    if ($sample.worker.executable -ine $first.worker.executable -or $sample.sid -cne $first.sid -or
        $sample.dataRoot -ine $first.dataRoot -or $sample.mode -cne $first.mode -or
        $sample.workerVersion -cne $first.workerVersion -or $sample.workerLockSha256 -cne $first.workerLockSha256 -or
        $sample.workerExecutableLastWriteTimeUtc -cne $first.workerExecutableLastWriteTimeUtc -or
        (Compare-Object @($first.files) @($sample.files) -Property name, sha256, length)) {
        throw "Worker identity differed at $($sample.label)."
    }
}
$samples | Select-Object label, applicationVersion, workerVersion, workerExecutableLastWriteTimeUtc |
    Tee-Object -FilePath (Join-Path $run 'worker-comparison.txt')
```

The worker identities match if all six samples pass, including file names, hashes, sizes and the pinned executable timestamp. PID and capture time can differ. The JSON retains UTC timestamps for all worker files.

## Compare with a live TIA session

This procedure compares two packages that ship the same worker. When testing a different pair, check each worker against its own lock. A changed worker can have a new cache directory and prompt for Openness approval again.\n\nFor a separately authorized live check, verify the installer, feed, package and worker identities. Keep the same Windows account and elevation across both versions. Read a known screen in an approved disposable TIA Portal V21.1 project. Verify that attachment blocks restart, disconnect, update and repeat the read. Record both prompts and results separately from the installed worker observations.
