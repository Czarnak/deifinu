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
