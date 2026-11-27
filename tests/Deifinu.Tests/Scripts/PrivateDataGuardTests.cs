using System.Diagnostics;
using System.Text;
using Xunit;

namespace Deifinu.Tests.Scripts;

/// <summary>Runs scripts/check-private-data.ps1 against a throw-away Git repository.</summary>
public sealed class PrivateDataGuardTests : IDisposable
{
    // Assembled from parts on purpose: the guard rejects the literal anywhere in the tree.
    private const string Token = "S" + "TX";

    private readonly string _repository = Directory
        .CreateTempSubdirectory("deifinu-guard-")
        .FullName;

    public PrivateDataGuardTests() => Git("init", "--quiet");

    [Fact]
    public void ACleanRepositoryPasses()
    {
        Write("notes.txt", "synthetic example");
        Git("add", "--", "notes.txt");

        var (exitCode, output) = RunGuard();

        Assert.True(exitCode == 0, output);
        Assert.Contains("1 file(s) checked, 0 violation(s)", output);
    }

    [Fact]
    public void AStagedTokenThatWasCleanedOnDiskIsReported()
    {
        Write("notes.txt", $"first line\n{Token} in the second line\n");
        Git("add", "--", "notes.txt");
        Write("notes.txt", "synthetic example");

        var (exitCode, output) = RunGuard();

        Assert.True(exitCode == 1, output);
        Assert.Contains("notes.txt:2: private token found (staged content)", output);
        Assert.DoesNotContain("in the second line", output);
    }

    [Fact]
    public void AStagedTokenInAFileDeletedOnDiskIsReported()
    {
        Write("notes.txt", Token);
        Git("add", "--", "notes.txt");
        File.Delete(Path.Combine(_repository, "notes.txt"));

        var (exitCode, output) = RunGuard();

        Assert.True(exitCode == 1, output);
        Assert.Contains("notes.txt:1: private token found (staged content)", output);
    }

    [Fact]
    public void AStagedBinaryFileIsScannedToo()
    {
        var path = Path.Combine(_repository, "blob.bin");
        File.WriteAllBytes(path, [0, 1, 2, .. Encoding.Unicode.GetBytes($" {Token} ")]);
        Git("add", "--", "blob.bin");
        File.WriteAllBytes(path, [0, 1, 2]);

        var (exitCode, output) = RunGuard();

        Assert.True(exitCode == 1, output);
        Assert.Contains("blob.bin: private token found (binary file) (staged content)", output);
    }

    [Fact]
    public void ATokenOnlyOnDiskIsStillReported()
    {
        Write("notes.txt", "synthetic example");
        Git("add", "--", "notes.txt");
        Write("notes.txt", Token);

        var (exitCode, output) = RunGuard();

        Assert.True(exitCode == 1, output);
        Assert.Contains("notes.txt:1: private token found", output);
        Assert.DoesNotContain("(staged content)", output);
    }

    [Fact]
    public void PathsThatDifferOnlyByCaseAreBothChecked()
    {
        Write("seed.txt", "synthetic example");
        var objectId = Git("hash-object", "-w", "--", "seed.txt").Trim();
        File.Delete(Path.Combine(_repository, "seed.txt"));
        Git("update-index", "--add", "--cacheinfo", $"100644,{objectId},docs/Notes.md");
        Git("update-index", "--add", "--cacheinfo", $"100644,{objectId},docs/notes.md");

        var (exitCode, output) = RunGuard();

        Assert.True(exitCode == 0, output);
        Assert.Contains("2 file(s) checked", output);
    }

    public void Dispose()
    {
        // Git marks its object files read-only, which blocks a plain recursive delete on Windows.
        foreach (
            var file in Directory.EnumerateFiles(_repository, "*", SearchOption.AllDirectories)
        )
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        Directory.Delete(_repository, recursive: true);
    }

    private void Write(string relativePath, string content) =>
        File.WriteAllText(Path.Combine(_repository, relativePath), content);

    private string Git(params string[] arguments)
    {
        var (exitCode, output) = Run("git", ["-C", _repository, .. arguments]);
        Assert.True(exitCode == 0, output);
        return output;
    }

    private (int ExitCode, string Output) RunGuard() =>
        Run("pwsh", ["-NoProfile", "-File", FindScript(), "-Root", _repository]);

    private static string FindScript()
    {
        for (
            var folder = new DirectoryInfo(AppContext.BaseDirectory);
            folder is not null;
            folder = folder.Parent
        )
        {
            var script = Path.Combine(folder.FullName, "scripts", "check-private-data.ps1");
            if (File.Exists(script))
            {
                return script;
            }
        }

        throw new FileNotFoundException(
            "scripts/check-private-data.ps1 was not found above the test output folder."
        );
    }

    private static (int ExitCode, string Output) Run(string program, string[] arguments)
    {
        var start = new ProcessStartInfo(program)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        using var process = Process.Start(start)!;
        var error = process.StandardError.ReadToEndAsync();
        var output = process.StandardOutput.ReadToEnd();
        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(60)), $"{program} did not finish.");
        return (process.ExitCode, output + error.Result);
    }
}
