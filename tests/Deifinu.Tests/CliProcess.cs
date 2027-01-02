using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Deifinu.Tests;

/// <summary>Exercise the public command boundary without consulting PATH or an installed CLI.</summary>
internal static class CliProcess
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private static readonly Lazy<string> Executable = new(Resolve);
    // Keep the attested files read-only across all invocations in this test host.
    private static readonly List<FileStream> EvidencePins = [];

    internal static (int ExitCode, string Output, string Error) Run(params string[] args) =>
        RunAsync(args).GetAwaiter().GetResult();

    internal static async Task<(int ExitCode, string Output, string Error)> RunAsync(params string[] args)
    {
        var start = new ProcessStartInfo(Executable.Value)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = StrictUtf8,
            StandardErrorEncoding = StrictUtf8,
        };
        foreach (var argument in args)
        {
            start.ArgumentList.Add(argument);
        }
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start the CLI.");
        process.StandardInput.Close();
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        try
        {
            await process.WaitForExitAsync(deadline.Token).ConfigureAwait(false);
            await Task.WhenAll(output, error).WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested)
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                await process.WaitForExitAsync().ConfigureAwait(false);
            }
            throw new TimeoutException("The CLI did not finish its offline contract within two minutes.");
        }
        return (process.ExitCode, await output.ConfigureAwait(false), await error.ConfigureAwait(false));
    }

    private static string Resolve()
    {
        var path = Environment.GetEnvironmentVariable("DEIFINU_CONTRACT_CLI");
        var report = Environment.GetEnvironmentVariable("DEIFINU_CONTRACT_HOST_REPORT");
        if (path is not null)
        {
            var current = Path.GetDirectoryName(path);
            if (
                !Path.IsPathFullyQualified(path)
                || !File.Exists(path)
                || !string.Equals(Path.GetExtension(path), ".exe", StringComparison.OrdinalIgnoreCase)
                || current is null
                || !string.Equals(Path.GetFileName(current), "current", StringComparison.OrdinalIgnoreCase)
                || !File.Exists(Path.Combine(current, "..", ".portable"))
            )
            {
                throw new InvalidOperationException("DEIFINU_CONTRACT_CLI must point to a staged portable CLI executable.");
            }
            path = Path.GetFullPath(path);
            if (report is not null)
            {
                static string Digest(string file)
                {
                    var input = File.OpenRead(file);
                    EvidencePins.Add(input);
                    return Convert.ToHexStringLower(SHA256.HashData(input));
                }
                var assembly = Path.ChangeExtension(path, ".dll");
                using var output = File.Open(report, FileMode.CreateNew, FileAccess.Write);
                JsonSerializer.Serialize(output, new
                {
                    path,
                    sha256 = Digest(path),
                    assemblySha256 = File.Exists(assembly) ? Digest(assembly) : null,
                });
            }
            return path;
        }
#if MANAGED_CLI_REFERENCE
        if (report is not null || Environment.GetEnvironmentVariable("DEIFINU_REQUIRE_PRODUCER_CONTRACT") == "1")
        {
            throw new InvalidOperationException("Set DEIFINU_CONTRACT_CLI for required executable tests.");
        }
        // Ordinary dotnet test runs use the apphost produced by the project
        // reference. Keep logs, settings and temporary workspaces private.
        var root = Directory.CreateTempSubdirectory("deifinu-contract-");
        AppDomain.CurrentDomain.ProcessExit += (_, _) =>
        {
            try { root.Delete(recursive: true); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        };
        File.WriteAllText(Path.Combine(root.FullName, ".portable"), "");
        var target = root.CreateSubdirectory("current").FullName;
        var source = AppContext.BaseDirectory;
        foreach (var file in Directory.EnumerateFiles(source))
        {
            var name = Path.GetFileName(file);
            if (name.StartsWith("deifinu-cli.", StringComparison.OrdinalIgnoreCase)
                || name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
            {
                File.Copy(file, Path.Combine(target, name));
            }
        }
        foreach (var file in Directory.EnumerateFiles(Path.Combine(source, "runtimes"), "*.dll", SearchOption.AllDirectories))
        {
            var destination = Path.Combine(target, Path.GetRelativePath(source, file));
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            File.Copy(file, destination);
        }
        return Path.Combine(target, "deifinu-cli.exe");
#else
        throw new InvalidOperationException("Set DEIFINU_CONTRACT_CLI for the independent executable tests.");
#endif
    }
}
