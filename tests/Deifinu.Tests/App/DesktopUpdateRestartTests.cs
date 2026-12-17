using Deifinu.App.Updates;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class DesktopUpdateRestartTests
{
    [Fact]
    public void NativeHandoffUsesTheExactPackageAndWaitsForTheHeadlessHelper()
    {
        const string root = @"C:\Portable Deifinu";
        const string updater = root + @"\Update.exe";
        const string cache = root + @"\packages\DeifinuDownloads\HASH";
        const string package = cache + @"\DeifinuDesktop-0.1.1-stable-full.nupkg";
        var nonce = Guid.NewGuid();

        var start = DesktopUpdateRestart.CreateUpdaterStart(updater, root, package, 123, nonce);

        Assert.False(start.UseShellExecute);
        Assert.Equal(updater, start.FileName);
        Assert.Equal(root, start.WorkingDirectory);
        Assert.Equal(new[]
        {
            "apply", "--package", package, "--waitPid", "123", "--rootDir", root,
            "--packageDir", cache, "--", "--deifinu-update-resume", nonce.ToString("N"),
        }, start.ArgumentList);
        Assert.Equal(nonce, DesktopUpdateRestart.ReadResumeNonce(start.ArgumentList.TakeLast(2).ToArray()));
    }

    [Fact]
    public void AHelperWithoutTheTrackedProtocolInputsDoesNotStartAnUpdater()
    {
        Assert.True(DesktopUpdateRestart.IsHelper(["--deifinu-update-coordinator"]));
        Assert.Equal(
            DesktopUpdateHelperStatus.Unclaimed,
            DesktopUpdateRestart.RunHelper(["--deifinu-update-coordinator"])
        );
        Assert.Null(DesktopUpdateRestart.ReadResumeNonce(["--deifinu-update-resume", "not-a-token"]));
    }
}
