using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.Cli;

/// <summary>
/// Runs the real deifinu-cli.exe with redirected output in a hidden console that uses a legacy code
/// page. Nothing here looks for or touches TIA Portal.
/// </summary>
public sealed class CliProcessTests : IDisposable
{
    // Characters that code page 437 either encodes differently or cannot encode at all.
    private const string FolderName = "Zürich-Łódź";

    private static readonly UTF8Encoding StrictUtf8 = new(
        encoderShouldEmitUTF8Identifier: false,
        throwOnInvalidBytes: true
    );

    private readonly string _temp = Directory.CreateTempSubdirectory("deifinu-cli-").FullName;
    private readonly string _folder;

    public CliProcessTests() =>
        _folder = Directory.CreateDirectory(Path.Combine(_temp, FolderName)).FullName;

    [Fact]
    public async Task RedirectedStandardOutputIsUtf8WithoutAByteOrderMark()
    {
        var (_, output, _) = await RunAsync(AppContext.BaseDirectory, "doctor --json");

        Assert.Equal((byte)'{', output[0]);
        using var report = JsonDocument.Parse(StrictUtf8.GetString(output));
        var details = report
            .RootElement.GetProperty("checks")
            .EnumerateArray()
            .Select(check => check.GetProperty("detail").GetString()!);
        Assert.Contains(details, detail => detail.Contains(_folder, StringComparison.Ordinal));
    }

    [Fact]
    public async Task RedirectedStandardErrorIsUtf8()
    {
        // A copy of the CLI without its worker\ folder names its own folder in the error.
        CopyCliFiles(_folder);

        var (exitCode, _, error) = await RunAsync(_folder, "worker ping");

        Assert.Equal(1, exitCode);
        Assert.Contains(FolderName, StrictUtf8.GetString(error));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AnExplicitMissingSavedDoesNotPublishAndVciOnlyCanBeRetried(bool zip)
    {
        var workspace = Directory.CreateDirectory(Path.Combine(_folder, "VCI")).FullName;
        await File.WriteAllTextAsync(
            Path.Combine(workspace, "Main.screen.hmi.yml"),
            "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n"
        );
        var saved = Path.Combine(_folder, "IM", "HMI", "I", "8", "Saved");
        var destination = Path.Combine(_folder, zip ? "bundle.deifinu" : "bundle");
        var common = new[] { "vci", "bundle", workspace, destination, "--json" };
        if (zip)
            common = [.. common, "--zip"];

        var failed = await RunBundleAsync([.. common, "--compiled", saved]);

        Assert.Equal(1, failed.ExitCode);
        using var rejected = JsonDocument.Parse(failed.Output);
        Assert.Equal("failure", rejected.RootElement.GetProperty("status").GetString());
        Assert.Equal("bundle-failed", rejected.RootElement.GetProperty("code").GetString());
        Assert.False(rejected.RootElement.TryGetProperty("destination", out _));
        Assert.DoesNotContain(_folder, failed.Output);
        Assert.Contains("Error creating VCI bundle", failed.Error);
        Assert.False(Path.Exists(destination));

        var retried = await RunBundleAsync([.. common, "--vci-only"]);

        Assert.Equal(0, retried.ExitCode);
        using var accepted = JsonDocument.Parse(retried.Output);
        Assert.Equal("success", accepted.RootElement.GetProperty("status").GetString());
        Assert.Equal(destination, accepted.RootElement.GetProperty("destination").GetString());
        Assert.Equal(JsonValueKind.Null, accepted.RootElement.GetProperty("graphics").ValueKind);
        Assert.Empty(retried.Error);
        Assert.True(zip ? File.Exists(destination) : Directory.Exists(destination));
    }

    [Fact]
    public async Task ConflictingBundleOptionsReturnOneStructuredUsageError()
    {
        var result = await RunBundleAsync([
            "vci", "bundle", "input", "output", "--compiled", "Saved", "--vci-only", "--json",
        ]);

        Assert.Equal(2, result.ExitCode);
        using var json = JsonDocument.Parse(result.Output);
        Assert.Equal("usageError", json.RootElement.GetProperty("status").GetString());
        Assert.Equal("invalid-arguments", json.RootElement.GetProperty("code").GetString());
        Assert.Contains("Usage:", result.Error);
    }

    [Fact]
    public async Task PortableCliKeepsItsLogWithThePortableCopy()
    {
        var current = CreatePortableCli();

        var (exitCode, _, _) = await RunAsync(current, "worker ping");

        Assert.Equal(1, exitCode);
        var log = Assert.Single(
            Directory.EnumerateFiles(Path.Combine(_folder, "data", "logs"), "*.jsonl")
        );
        Assert.Contains("cliStarted", File.ReadAllText(log));
    }

    [Fact]
    public async Task PortableCliReportsWhenItsDataDirectoryCannotBeUsed()
    {
        var current = CreatePortableCli();
        File.WriteAllText(Path.Combine(_folder, "data"), "preserve");

        var (exitCode, output, error) = await RunAsync(current, "worker ping");

        Assert.Equal(1, exitCode);
        Assert.Empty(output);
        Assert.Contains("writable folder", StrictUtf8.GetString(error));
        Assert.Equal("preserve", File.ReadAllText(Path.Combine(_folder, "data")));
    }

    [Fact]
    public async Task PortableCliCannotStartDuringDesktopHandoffAndRecoversAfterCancellation()
    {
        var current = CreatePortableCli();
        var gate = new InstallationActivityGate(Path.Combine(_folder, "data", "installation-activity"));
        Assert.Equal(InstallationBlockReason.None, gate.TryEnter(InstallationHostRole.Desktop, out var desktop));
        using var lease = Assert.IsType<InstallationHostLease>(desktop);
        Assert.Equal(InstallationBlockReason.None, gate.TryBeginHandoff(lease, out var handoff));

        var (blockedExit, blockedOutput, blockedError) = await RunAsync(current, "--help");

        Assert.Equal(1, blockedExit);
        Assert.Empty(blockedOutput);
        Assert.Contains("update is in progress", StrictUtf8.GetString(blockedError));
        Assert.False(Directory.Exists(Path.Combine(_folder, "data", "logs")));

        Assert.IsType<InstallationUpdateHandoff>(handoff).CancelFailedLaunch();
        var (successfulExit, output, _) = await RunAsync(current, "--help");

        Assert.Equal(0, successfulExit);
        Assert.NotEmpty(output);
    }

    private string CreatePortableCli()
    {
        var current = Directory.CreateDirectory(Path.Combine(_folder, "current")).FullName;
        File.WriteAllText(Path.Combine(_folder, ".portable"), "");
        CopyCliFiles(current);
        return current;
    }

    private static void CopyCliFiles(string destination)
    {
        // Every DLL goes along: a package newer than the runtime's copy is loaded from this folder.
        foreach (var file in Directory.EnumerateFiles(AppContext.BaseDirectory))
        {
            var name = Path.GetFileName(file);
            if (
                name.StartsWith("deifinu-cli.", StringComparison.OrdinalIgnoreCase)
                || name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
            )
            {
                File.Copy(file, Path.Combine(destination, name));
            }
        }
    }

    public void Dispose() => Directory.Delete(_temp, recursive: true);

    private static async Task<(int ExitCode, string Output, string Error)> RunBundleAsync(
        IReadOnlyList<string> arguments
    )
    {
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "deifinu-cli.exe"))
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = StrictUtf8,
            StandardErrorEncoding = StrictUtf8,
            CreateNoWindow = true,
        };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);

        using var process = Process.Start(start)!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
        var error = process.StandardError.ReadToEndAsync(timeout.Token);
        await Task.WhenAll(output, error, process.WaitForExitAsync(timeout.Token));
        return (process.ExitCode, await output, await error);
    }

    private async Task<(int ExitCode, byte[] Output, byte[] Error)> RunAsync(
        string cliFolder,
        string arguments
    )
    {
        var cli = Path.Combine(cliFolder, "deifinu-cli.exe");
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"))
        {
            Arguments = $"/d /s /c \"chcp 437 >nul && \"{cli}\" {arguments}\"",
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            // A console of its own, so chcp does not change the one running the tests.
            CreateNoWindow = true,
        };
        start.Environment.Remove("TiaPortalV21Dir");
        start.Environment.Remove("TiaPortalV21_1Dir");
        start.Environment["TiaPortalLocation"] = _folder;

        using var process = Process.Start(start)!;
        using var output = new MemoryStream();
        using var error = new MemoryStream();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        await Task.WhenAll(
            process.StandardOutput.BaseStream.CopyToAsync(output, timeout.Token),
            process.StandardError.BaseStream.CopyToAsync(error, timeout.Token),
            process.WaitForExitAsync(timeout.Token)
        );
        return (process.ExitCode, output.ToArray(), error.ToArray());
    }
}
