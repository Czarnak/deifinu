using System.Diagnostics;
using Xunit;

namespace Deifinu.Tests.Scripts;

public sealed class PrivateDistributionAuditTests : IDisposable
{
    private readonly DirectoryInfo _repository = Directory.CreateTempSubdirectory(
        "deifinu-distribution-audit-"
    );

    public PrivateDistributionAuditTests()
    {
        var git = Run("git", "-C", _repository.FullName, "init", "--quiet");
        Assert.True(git.ExitCode == 0, git.Error);
        File.WriteAllText(Path.Combine(_repository.FullName, ".git", "info", "exclude"), "out/\n");
    }

    [Fact]
    public void ExplicitDistributionRootChecksImagesThatGitIgnores()
    {
        const string privateLink = "file:///synthetic/reference.png";
        var assets = Directory.CreateDirectory(
            Path.Combine(_repository.FullName, "out", "guide", "assets")
        );
        File.WriteAllText(
            Path.Combine(assets.FullName, "control.svg"),
            $"""<svg xmlns="http://www.w3.org/2000/svg"><image href="{privateLink}"/></svg>"""
        );

        var baseline = RunGuard();
        Assert.True(baseline.ExitCode == 0, baseline.Output + baseline.Error);

        var result = RunGuard("-DistributionRoot", "out");
        Assert.True(result.ExitCode == 1, result.Output + result.Error);
        Assert.Contains(
            "[svg-external-path] distribution #1 guide/assets/control.svg: image audit finding",
            result.Output
        );
        Assert.DoesNotContain(privateLink, result.Output + result.Error);
        Assert.DoesNotContain(_repository.FullName, result.Output + result.Error);
        Assert.Empty(result.Error);
    }

    [Fact]
    public void MissingDistributionRootIsIncompleteAndThePathIsNotPrinted()
    {
        const string rootName = "missing-synthetic-output";
        var result = RunGuard("-DistributionRoot", Path.Combine(_repository.FullName, rootName));

        Assert.True(result.ExitCode == 2, result.Output + result.Error);
        Assert.Contains("distribution #1", result.Error);
        Assert.DoesNotContain(rootName, result.Output + result.Error);
        Assert.DoesNotContain(_repository.FullName, result.Output + result.Error);
    }

    public void Dispose() => _repository.Delete(recursive: true);

    private (int ExitCode, string Output, string Error) RunGuard(params string[] arguments) =>
        Run("pwsh", ["-NoProfile", "-File", FindScript(), "-Root", _repository.FullName, .. arguments]);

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

    private static (int ExitCode, string Output, string Error) Run(
        string program,
        params string[] arguments
    )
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
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(TimeSpan.FromSeconds(60)))
        {
            process.Kill(entireProcessTree: true);
            throw new TimeoutException($"{program} did not finish.");
        }
        return (process.ExitCode, output.GetAwaiter().GetResult(), error.GetAwaiter().GetResult());
    }
}
