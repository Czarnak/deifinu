using Deifinu.App.Startup;
using Deifinu.Core.Diagnostics;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class ViewerStartupTests : IDisposable
{
    private const string Runtime = "159.0.4402.55";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-viewer-");

    [Theory]
    [InlineData("index.html")]
    [InlineData("assets/index-Demo.js")]
    [InlineData("assets/index-Demo.css")]
    public async Task MissingPackagedFilesKeepTheBrowserUnstartedAndCanBeRepaired(string missing)
    {
        WriteViewerFiles();
        File.Delete(Path.Combine(_root.FullName, missing));

        var failed = await Run((_, _) => throw new InvalidOperationException("Browser should not start."));

        Assert.Equal(ViewerFailure.AssetsMissing, failed.Failure);
        Assert.Null(failed.RuntimeVersion);
        AssertSafeCode(failed, ViewerStartupErrorCodes.AssetsMissing);

        WriteViewerFiles();
        var ready = await Run(Ready);
        Assert.Null(ready.Failure);
        Assert.Equal(Runtime, ready.RuntimeVersion);
    }

    [Theory]
    [InlineData(nameof(ViewerFailure.RuntimeMissing), ViewerStartupErrorCodes.RuntimeMissing, false)]
    [InlineData(nameof(ViewerFailure.RuntimeIncompatible), ViewerStartupErrorCodes.RuntimeIncompatible, false)]
    [InlineData(nameof(ViewerFailure.ProfileInaccessible), ViewerStartupErrorCodes.ProfileInaccessible, true)]
    [InlineData(nameof(ViewerFailure.InitializationFailed), ViewerStartupErrorCodes.InitializationFailed, true)]
    public async Task StartupFailuresRemainDistinctOnRetry(string failure, string code, bool foundRuntime)
    {
        WriteViewerFiles();
        var expected = Enum.Parse<ViewerFailure>(failure);

        var failed = await Run((reportVersion, _) =>
        {
            if (foundRuntime)
            {
                reportVersion(Runtime);
            }
            throw new ViewerStartupException(expected);
        });

        Assert.Equal(expected, failed.Failure);
        Assert.Equal(foundRuntime ? Runtime : null, failed.RuntimeVersion);
        AssertSafeCode(failed, code);

        var ready = await Run(Ready);
        Assert.Null(ready.Failure);
        Assert.Equal(Runtime, ready.RuntimeVersion);
    }

    [Fact]
    public async Task AViewerThatNeverBecomesReadyTimesOutWithItsActualRuntime()
    {
        WriteViewerFiles();
        var failed = await ViewerStartup.RunAsync(
            _root.FullName,
            (reportVersion, cancellationToken) =>
            {
                reportVersion(Runtime);
                return Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            },
            TimeSpan.FromMilliseconds(20),
            CancellationToken.None
        );

        Assert.Equal(ViewerFailure.InitializationTimedOut, failed.Failure);
        Assert.Equal(Runtime, failed.RuntimeVersion);
        AssertSafeCode(failed, ViewerStartupErrorCodes.InitializationTimedOut);
        Assert.Null((await Run(Ready)).Failure);
    }

    [Fact]
    public async Task UnexpectedFailuresArePublishedWithoutRawExceptionText()
    {
        WriteViewerFiles();
        var failed = await Run((_, _) => throw new InvalidOperationException("User and profile path omitted"));

        Assert.Equal(ViewerFailure.InitializationFailed, failed.Failure);
        AssertSafeCode(failed, ViewerStartupErrorCodes.InitializationFailed);
        Assert.DoesNotContain("profile path", failed.ToString());
    }

    [Fact]
    public async Task WindowCloseCancelsStartupWithoutCreatingARecoveryResult()
    {
        WriteViewerFiles();
        using var lifetime = new CancellationTokenSource();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var attempt = ViewerStartup.RunAsync(
            _root.FullName,
            (_, token) =>
            {
                started.SetResult();
                return Task.Delay(Timeout.InfiniteTimeSpan, token);
            },
            TimeSpan.FromSeconds(5),
            lifetime.Token
        );
        await started.Task;

        lifetime.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => attempt);
    }

    private Task<ViewerStartupResult> Run(Func<Action<string>, CancellationToken, Task> browser) =>
        ViewerStartup.RunAsync(_root.FullName, browser, TimeSpan.FromSeconds(5), CancellationToken.None);

    private static Task Ready(Action<string> reportVersion, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        reportVersion(Runtime);
        return Task.CompletedTask;
    }

    private static void AssertSafeCode(ViewerStartupResult result, string expected) =>
        Assert.Equal(expected, DiagnosticReport.AllowlistedErrorCode(ViewerStartup.DiagnosticCode(result.Failure!.Value)));

    private void WriteViewerFiles()
    {
        File.WriteAllText(Path.Combine(_root.FullName, "index.html"), """
            <script type="module" crossorigin src="./assets/index-Demo.js"></script>
            <link rel="stylesheet" crossorigin href="./assets/index-Demo.css">
            """);
        Directory.CreateDirectory(Path.Combine(_root.FullName, "assets"));
        File.WriteAllText(Path.Combine(_root.FullName, "assets", "index-Demo.js"), "// fixture");
        File.WriteAllText(Path.Combine(_root.FullName, "assets", "index-Demo.css"), "/* fixture */");
    }

    public void Dispose() => _root.Delete(recursive: true);
}
