# Windows offline benchmark. Only process startup through exit is timed.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Executable,
    [Parameter(Mandatory)][string]$ArgumentsFile,
    [Parameter(Mandatory)][string]$WorkingDirectory,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Measuring the CLI requires Windows.' }
foreach ($path in $Executable, $ArgumentsFile, $WorkingDirectory, $OutputDirectory) {
    if (-not [IO.Path]::IsPathFullyQualified($path)) { throw "Expected an absolute path: $path" }
}
if (-not [IO.File]::Exists($Executable)) { throw "Missing CLI: $Executable" }
if ([IO.Directory]::GetFileSystemEntries($OutputDirectory).Length) { throw 'Output directory must be empty.' }

$start = [Diagnostics.ProcessStartInfo]::new()
$start.WorkingDirectory = $WorkingDirectory
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
switch ([IO.Path]::GetExtension($Executable)) {
    '.exe' { $start.FileName = $Executable }
    '.dll' {
        $start.FileName = (Get-Command dotnet.exe -CommandType Application | Select-Object -First 1).Source
        $start.ArgumentList.Add($Executable)
    }
    default { throw 'Expected a CLI executable (.exe) or managed assembly (.dll).' }
}
$arguments = [Text.Json.JsonSerializer]::Deserialize([IO.File]::ReadAllText($ArgumentsFile), [string[]])
if ($null -eq $arguments) { throw 'Expected a JSON array of CLI arguments.' }
foreach ($argument in $arguments) {
    if ($null -eq $argument) { throw 'Expected only strings in the CLI argument array.' }
    $start.ArgumentList.Add($argument)
}

# Keep the process handle open to query the Windows high-water mark after exit.
# Polling Process.PeakWorkingSet64 can miss short-lived processes.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class CliMeasurement
{
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryCounters
    {
        public uint Size, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage, PeakPagefileUsage;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool K32GetProcessMemoryInfo(
        SafeProcessHandle process, out MemoryCounters counters, int size);

    public static object Run(ProcessStartInfo start, string outputDirectory)
    {
        using var stdout = File.Open(Path.Combine(outputDirectory, "stdout.bin"), FileMode.CreateNew);
        using var stderr = File.Open(Path.Combine(outputDirectory, "stderr.bin"), FileMode.CreateNew);
        using var process = new Process { StartInfo = start };
        var timer = Stopwatch.StartNew();
        if (!process.Start()) throw new InvalidOperationException("Could not start the CLI.");
        try
        {
            process.StandardInput.Close();
            var output = process.StandardOutput.BaseStream.CopyToAsync(stdout);
            var errors = process.StandardError.BaseStream.CopyToAsync(stderr);
            if (!process.WaitForExit(120000)) throw new TimeoutException("CLI did not exit within 120s.");
            timer.Stop();
            if (!Task.WaitAll(new[] { output, errors }, 10000))
                throw new TimeoutException("CLI streams did not close within 10s of exit.");
            if (!K32GetProcessMemoryInfo(process.SafeHandle, out var counters, Marshal.SizeOf<MemoryCounters>()))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (counters.PeakWorkingSetSize == UIntPtr.Zero)
                throw new InvalidOperationException("Missing process memory measurement.");
            return new {
                exitCode = process.ExitCode,
                elapsedMs = timer.Elapsed.TotalMilliseconds,
                peakWorkingSetBytes = counters.PeakWorkingSetSize.ToUInt64()
            };
        }
        finally
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                process.WaitForExit(10000);
            }
        }
    }
}
'@

$metrics = [CliMeasurement]::Run($start, $OutputDirectory)
$metrics | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutputDirectory 'metrics.json') -Encoding utf8NoBOM
