using System.ComponentModel;
using System.Diagnostics;
using System.IO;

namespace Deifinu.App.Updates;

internal static class DesktopDeltaPatcher
{
    private static readonly TimeSpan PatchTimeout = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan ExitTimeout = TimeSpan.FromSeconds(10);

    // The caller must retain the private staging directory if the updater could still be writing to it.
    internal sealed class ProcessExitUnconfirmedException(Exception innerException)
        : IOException("Could not confirm that the delta patch process exited.", innerException);

    internal static async Task PatchAsync(
        string updaterPath,
        string basePackage,
        string deltaPackage,
        string outputPackage,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var source = Path.GetFullPath(updaterPath);
        var output = Path.GetFullPath(outputPackage);
        var staging = Path.GetDirectoryName(output)
            ?? throw new IOException("Delta staging directory is missing.");
        if (
            (
                File.GetAttributes(source)
                & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)
            ) != 0
            || (
                File.GetAttributes(staging)
                & (FileAttributes.Directory | FileAttributes.ReparsePoint)
            ) != FileAttributes.Directory
            || File.Exists(output)
            || Directory.Exists(output)
        )
        {
            throw new IOException(
                "Delta patching requires an ordinary updater and fresh private output."
            );
        }

        // Velopack locates some working files relative to its executable. Run a private copy.
        var updater = Path.Combine(staging, "Update.exe");
        File.Copy(source, updater, overwrite: false);
        var start = new ProcessStartInfo(updater)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = staging,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        start.Environment["TEMP"] = staging;
        start.Environment["TMP"] = staging;
        string[] arguments =
        [
            "--silent",
            "--log",
            Path.Combine(staging, "patch.log"),
            "--rootDir",
            staging,
            "patch",
            "--old",
            Path.GetFullPath(basePackage),
            "--output",
            output,
            "--delta",
            Path.GetFullPath(deltaPackage),
        ];
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        cancellationToken.ThrowIfCancellationRequested();
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(PatchTimeout);
        using var process = new Process { StartInfo = start };
        try
        {
            if (!process.Start())
            {
                throw new IOException("Could not start the delta patch process.");
            }
        }
        catch (Win32Exception exception)
        {
            throw new IOException("Could not start the delta patch process.", exception);
        }

        try
        {
            await Task.WhenAll(
                    process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, limit.Token),
                    process.StandardError.BaseStream.CopyToAsync(Stream.Null, limit.Token),
                    process.WaitForExitAsync(limit.Token)
                )
                .WaitAsync(limit.Token)
                .ConfigureAwait(false);
        }
        catch (Exception exception)
            when (exception
                    is OperationCanceledException
                        or IOException
                        or InvalidOperationException
            )
        {
            await StopAsync(process).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            throw new IOException(
                exception is OperationCanceledException
                    ? "Delta patching timed out."
                    : "Delta patching failed.",
                exception
            );
        }

        cancellationToken.ThrowIfCancellationRequested();
        if (process.ExitCode != 0 || !File.Exists(output))
        {
            throw new IOException(
                $"Delta patching did not produce a package (exit code {process.ExitCode})."
            );
        }
    }

    private static async Task StopAsync(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                try
                {
                    process.Kill();
                }
                catch (Exception exception)
                    when ((exception is InvalidOperationException or Win32Exception)
                        && process.HasExited
                    )
                {
                    // The patch completed before the kill took effect.
                }
            }

            using var timeout = new CancellationTokenSource(ExitTimeout);
            await process.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (Exception exception)
            when (exception
                    is OperationCanceledException
                        or InvalidOperationException
                        or Win32Exception
            )
        {
            throw new ProcessExitUnconfirmedException(exception);
        }
    }
}
