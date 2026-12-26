using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class UpdateSettingsControllerTests
{
    [Theory]
    [InlineData(true, true, 1)]
    [InlineData(true, false, 0)]
    [InlineData(false, true, 0)]
    public async Task StartupChecksOnlyOnceAndOnlyWhenConfigured(
        bool configured,
        bool startup,
        int checks
    )
    {
        var fixture = new Fixture(Preferences(configured ? UpdateSourceKind.GitHub : UpdateSourceKind.None, startup));
        using var controller = fixture.CreateController();

        await controller.StartAsync();
        await controller.StartAsync();
        if (fixture.Preferences.Source == UpdateSourceKind.None)
        {
            await controller.CheckNowAsync();
            Assert.Equal(DesktopUpdateStatus.Disabled, controller.State.CheckStatus);
        }

        Assert.Equal(checks, fixture.Checks);
        Assert.Equal(0, fixture.Downloads);
        Assert.Equal(0, fixture.Restarts);
    }

    [Fact]
    public async Task PrereleasePreferenceClearsPendingRestartBeforeAStableRecheckFinishes()
    {
        var fixture = new Fixture(Preferences(includePrereleases: true));
        fixture.Check = _ => Task.FromResult(Offer(fixture.Preferences, "0.2.0-rc.2", "beta"));
        using var controller = fixture.CreateController();
        await controller.StartAsync();
        await controller.DownloadAsync();
        Assert.True(controller.State.CanRestart);
        Assert.True(controller.State.IsPrerelease);

        var stable = Pending<DesktopUpdateCheckResult>();
        fixture.Check = _ => stable.Task;
        var changed = controller.SetPreferencesAsync(fixture.Preferences with { IncludePrereleases = false });

        Assert.False(controller.State.Preferences.IncludePrereleases);
        Assert.Null(controller.State.OfferVersion);
        Assert.False(controller.State.CanRestart);
        Assert.Equal(UpdateSettingsOperation.Checking, controller.State.Operation);
        await controller.RestartAsync();
        Assert.Equal(0, fixture.Restarts);

        stable.SetResult(UpToDate());
        await changed;
        Assert.Equal(DesktopUpdateStatus.UpToDate, controller.State.CheckStatus);
        Assert.False(controller.State.CanRestart);
    }

    [Fact]
    public async Task LateDownloadCannotRestoreRestartAfterPrereleaseOptOut()
    {
        var fixture = new Fixture(Preferences(includePrereleases: true));
        var beta = Offer(fixture.Preferences, "0.2.0-rc.2", "beta");
        fixture.Check = _ => Task.FromResult(beta);
        using var controller = fixture.CreateController();
        await controller.StartAsync();

        var pendingDownload = Pending<DownloadedDesktopUpdate>();
        CancellationToken downloadToken = default;
        fixture.Download = (_, token) =>
        {
            downloadToken = token;
            return pendingDownload.Task;
        };
        var download = controller.DownloadAsync();
        Assert.Equal(UpdateSettingsOperation.Downloading, controller.State.Operation);

        fixture.Check = _ => Task.FromResult(UpToDate());
        await controller.SetPreferencesAsync(fixture.Preferences with { IncludePrereleases = false });
        Assert.True(downloadToken.IsCancellationRequested);
        Assert.False(controller.State.CanRestart);

        pendingDownload.SetResult(new(beta.Offer!, "cached-beta.nupkg"));
        await download;

        Assert.Equal(DesktopUpdateStatus.UpToDate, controller.State.CheckStatus);
        Assert.Null(controller.State.OfferVersion);
        Assert.False(controller.State.CanRestart);
    }

    [Fact]
    public async Task LateCheckFromAnOldFolderCannotReplaceTheNewSourceOffer()
    {
        var fixture = new Fixture(Preferences(UpdateSourceKind.LocalFolder));
        var oldOffer = Offer(fixture.Preferences, "0.3.0");
        var oldCheck = Pending<DesktopUpdateCheckResult>();
        CancellationToken checkToken = default;
        fixture.Check = token =>
        {
            checkToken = token;
            return oldCheck.Task;
        };
        using var controller = fixture.CreateController();
        var startup = controller.StartAsync();

        fixture.Check = _ => Task.FromResult(Offer(fixture.Preferences, "0.2.0"));
        await controller.SetPreferencesAsync(fixture.Preferences with { LocalFolder = @"C:\other-updates" });
        Assert.True(checkToken.IsCancellationRequested);

        oldCheck.SetResult(oldOffer);
        await startup;

        Assert.Equal(@"C:\other-updates", controller.State.Preferences.LocalFolder);
        Assert.Equal("0.2.0", controller.State.OfferVersion);
        Assert.True(controller.State.CanDownload);
    }

    [Fact]
    public async Task RelaunchCanRediscoverTheOfferWithoutRestoringRestart()
    {
        var fixture = new Fixture(Preferences());
        fixture.Check = _ => Task.FromResult(Offer(fixture.Preferences, "0.2.0"));
        using (var original = fixture.CreateController())
        {
            await original.StartAsync();
            Assert.Equal(0, fixture.Downloads);
            Assert.Equal(0, fixture.Restarts);
            await original.DownloadAsync();
            Assert.True(original.State.CanRestart);
            Assert.Equal(0, fixture.Restarts);
        }

        using var relaunched = fixture.CreateController();
        Assert.False(relaunched.State.CanRestart);
        await relaunched.StartAsync();

        Assert.Equal("0.2.0", relaunched.State.OfferVersion);
        Assert.True(relaunched.State.CanDownload);
        Assert.False(relaunched.State.CanRestart);
        Assert.Equal(1, fixture.Downloads);
        Assert.Equal(0, fixture.Restarts);
    }

    [Fact]
    public async Task OlderStableStaysUpToDateUntilAnEligibleFinalIsFound()
    {
        var fixture = new Fixture(Preferences());
        fixture.Check = _ => Task.FromResult(UpToDate());
        using var controller = fixture.CreateController();
        await controller.StartAsync();

        Assert.Equal(DesktopUpdateStatus.UpToDate, controller.State.CheckStatus);
        Assert.False(controller.State.CanDownload);

        fixture.Check = _ => Task.FromResult(Offer(fixture.Preferences, "0.2.0"));
        await controller.CheckNowAsync();

        Assert.Equal(DesktopUpdateStatus.UpdateAvailable, controller.State.CheckStatus);
        Assert.Equal("0.2.0", controller.State.OfferVersion);
        Assert.False(controller.State.IsPrerelease);
        Assert.True(controller.State.CanDownload);
    }

    [Fact]
    public async Task StartupToggleKeepsDownloadAndBlockedRestartCanBeRetried()
    {
        var fixture = new Fixture(Preferences());
        fixture.Check = _ => Task.FromResult(Offer(fixture.Preferences, "0.2.0"));
        fixture.Restart = (_, _) => Task.FromResult<UpdateRestartBlocker?>(UpdateRestartBlocker.DesktopActive);
        using var controller = fixture.CreateController();
        await controller.StartAsync();
        await controller.DownloadAsync();

        await controller.SetPreferencesAsync(fixture.Preferences with { CheckAtStartup = false });
        Assert.False(controller.State.Preferences.CheckAtStartup);
        Assert.True(controller.State.CanRestart);
        Assert.Equal(1, fixture.Checks);

        await controller.RestartAsync();
        Assert.Equal(UpdateSettingsFailure.Restart, controller.State.Failure);
        Assert.Equal(UpdateRestartBlocker.DesktopActive, controller.State.RestartBlocker);
        Assert.True(controller.State.CanRestart);

        fixture.Restart = (_, _) => Task.FromResult<UpdateRestartBlocker?>(null);
        await controller.RestartAsync();
        Assert.False(controller.State.CanRestart);
        Assert.Null(controller.State.RestartBlocker);
        Assert.Equal(2, fixture.Restarts);
    }

    private static UpdatePreferences Preferences(
        UpdateSourceKind source = UpdateSourceKind.GitHub,
        bool startup = true,
        bool includePrereleases = false
    ) => new(source, source == UpdateSourceKind.LocalFolder ? @"C:\updates" : null, startup, includePrereleases);

    private static DesktopUpdateCheckResult UpToDate() => new(DesktopUpdateStatus.UpToDate, null, []);

    private static DesktopUpdateCheckResult Offer(UpdatePreferences preferences, string version, string channel = "stable")
    {
        var asset = new VelopackAsset
        {
            Version = SemanticVersion.Parse(version),
            FileName = $"DeifinuDesktop-{version}-{channel}-full.nupkg",
            Size = 100,
            SHA256 = new string('A', 64),
        };
        var fakeFeed = new UpdateFeedDocument([], [], null, _ => { }, (_, _) => throw new NotSupportedException());
        return new(DesktopUpdateStatus.UpdateAvailable, new(preferences, channel, asset, fakeFeed), []);
    }

    private static TaskCompletionSource<T> Pending<T>() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private sealed class Fixture(UpdatePreferences preferences)
    {
        internal UpdatePreferences Preferences { get; set; } = preferences;
        internal Func<CancellationToken, Task<DesktopUpdateCheckResult>> Check { get; set; } =
            _ => Task.FromResult(UpToDate());
        internal Func<DesktopUpdateOffer, CancellationToken, Task<DownloadedDesktopUpdate>> Download { get; set; } =
            (offer, _) => Task.FromResult(new DownloadedDesktopUpdate(offer, "cached-update.nupkg"));
        internal Func<DownloadedDesktopUpdate, CancellationToken, Task<UpdateRestartBlocker?>> Restart { get; set; } =
            (_, _) => Task.FromResult<UpdateRestartBlocker?>(null);
        internal int Checks { get; private set; }
        internal int Downloads { get; private set; }
        internal int Restarts { get; private set; }

        internal UpdateSettingsController CreateController() => new(
            () => Preferences,
            value => Preferences = value,
            cancellationToken =>
            {
                Checks++;
                return Check(cancellationToken);
            },
            (offer, cancellationToken) =>
            {
                Downloads++;
                return Download(offer, cancellationToken);
            },
            (download, cancellationToken) =>
            {
                Restarts++;
                return Restart(download, cancellationToken);
            }
        );
    }
}
