using Deifinu.App.Bridge;
using Deifinu.App.Updates;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.App;

public sealed partial class DesktopUpdateServiceTests
{
    [Theory]
    [InlineData("corrupt", true)]
    [InlineData("missing-file", true)]
    [InlineData("missing-parent", true)]
    [InlineData("locked", false)]
    [InlineData("missing-helper", false)]
    [InlineData("attached", false)]
    [InlineData("dirty", false)]
    public async Task SameOfferCanRecoverAfterBlockedRestart(string fault, bool redownload)
    {
        var copies = 0;
        var starts = 0;
        var source = new TestSource(channel => Feed("0.1.1", channel, () => copies++));
        var service = Service(source);
        var gate = new InstallationActivityGate(Path.Combine(_cache.FullName, "activity"));
        Assert.Equal(InstallationBlockReason.None, gate.TryEnter(InstallationHostRole.Desktop, out var lease));
        using var desktop = Assert.IsType<InstallationHostLease>(lease);
        using var host = new HostBridge("0.1.0", () => new());
        var blocker = fault switch
        {
            "attached" => HostRestartBlocker.TiaAttached,
            "dirty" => HostRestartBlocker.EditorUnsaved,
            _ => HostRestartBlocker.None,
        };
        async Task<UpdateRestartBlocker?> Restart(DownloadedDesktopUpdate download, CancellationToken token)
        {
            var result = await DesktopUpdateRestart.TryStartHandoffCoreAsync(
                service, download, gate, desktop,
                blocker == HostRestartBlocker.None
                    ? host.TryReserveRestartAsync
                    : _ => Task.FromResult<(IDisposable?, HostRestartBlocker)>((null, blocker)),
                () => false,
                _ =>
                {
                    starts++;
                    throw new FileNotFoundException("Synthetic missing helper.");
                },
                token
            );
            return result.Blocker;
        }

        using var controller = new UpdateSettingsController(
            () => _preferences, value => _preferences = value,
            service.CheckAsync, service.DownloadAsync, Restart
        );
        await controller.CheckNowAsync();
        await controller.DownloadAsync();
        Assert.True(controller.State.CanRestart);
        var package = Assert.Single(_cache.GetFiles("*.nupkg", SearchOption.AllDirectories));
        switch (fault)
        {
            case "corrupt":
                await File.AppendAllTextAsync(package.FullName, "corruption");
                break;
            case "missing-file":
                package.Delete();
                break;
            case "missing-parent":
                package.Delete();
                package.Directory!.Delete();
                break;
        }
        using (fault == "locked" ? package.Open(FileMode.Open, FileAccess.ReadWrite, FileShare.None) : null)
            await controller.RestartAsync();

        Assert.Equal(UpdateSettingsFailure.Restart, controller.State.Failure);
        Assert.Equal("0.1.1", controller.State.OfferVersion);
        Assert.Equal(fault == "missing-helper" ? 1 : 0, starts);
        Assert.Equal(redownload, controller.State.CanDownload);
        Assert.Equal(!redownload, controller.State.CanRestart);
        Assert.Equal(fault switch
        {
            "attached" => UpdateRestartBlocker.DisconnectTia,
            "dirty" => UpdateRestartBlocker.EditorUnsaved,
            "locked" => UpdateRestartBlocker.PackageUnavailable,
            _ when redownload => UpdateRestartBlocker.PackageInvalid,
            _ => UpdateRestartBlocker.StartFailed,
        }, controller.State.RestartBlocker);

        // Rediscovering the identical offer must not restore an invalid download.
        await controller.CheckNowAsync();
        Assert.Equal(redownload, controller.State.CanDownload);
        if (redownload)
        {
            await controller.RestartAsync();
            Assert.Equal(0, starts);
            await controller.DownloadAsync();
        }
        Assert.Equal(redownload ? 2 : 1, copies);
        Assert.True(controller.State.CanRestart);
        blocker = HostRestartBlocker.None;
        await controller.RestartAsync();
        Assert.Equal(fault == "missing-helper" ? 2 : 1, starts);
        Assert.True(controller.State.CanRestart);
        Assert.Equal(HostRestartBlocker.None, host.TryReserveClose(host.EditorChanges));
    }
}
