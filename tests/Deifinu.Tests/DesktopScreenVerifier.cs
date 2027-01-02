using System.Diagnostics;
using System.Text;

namespace Deifinu.Tests;

/// <summary>Exercise the desktop TypeScript verifier with the bridge's real JSON requests.</summary>
internal static class DesktopScreenVerifier
{
    private static readonly Lock Gate = new();
    private static readonly Lazy<Process> Node = new(Start);

    internal static string VerifyScreen(string request)
    {
        // A single request owns both pipes until its response arrives.
        lock (Gate)
        {
            var process = Node.Value;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            try
            {
                var line = System.Text.Json.JsonSerializer.Serialize(request);
                process.StandardInput.WriteLineAsync(line.AsMemory(), timeout.Token).GetAwaiter().GetResult();
                return process.StandardOutput.ReadLineAsync(timeout.Token).AsTask().GetAwaiter().GetResult()
                    ?? throw new InvalidOperationException("The desktop verifier exited without a response.");
            }
            catch (OperationCanceledException)
            {
                // A late response cannot be allowed to satisfy the next request.
                if (!process.HasExited)
                    process.Kill(entireProcessTree: true);
                throw new TimeoutException("The desktop verifier did not respond within 30 seconds.");
            }
        }
    }

    private static Process Start()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
        {
            var script = Path.Combine(folder.FullName, "web", "test", "support", "desktop-screen-verifier.mjs");
            if (!File.Exists(script))
                continue;

            var start = new ProcessStartInfo("node")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                StandardInputEncoding = new UTF8Encoding(false),
                StandardOutputEncoding = Encoding.UTF8,
                ArgumentList = { script },
            };
            var process = Process.Start(start) ?? throw new InvalidOperationException("Cannot start Node.js.");
            AppDomain.CurrentDomain.ProcessExit += (_, _) =>
            {
                process.StandardInput.Close();
                if (!process.WaitForExit(2000))
                    process.Kill(entireProcessTree: true);
                process.Dispose();
            };
            return process;
        }

        throw new FileNotFoundException("Cannot find the desktop verifier above the test output folder.");
    }
}
