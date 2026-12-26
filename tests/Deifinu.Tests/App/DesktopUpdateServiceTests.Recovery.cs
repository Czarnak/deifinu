using Deifinu.App.Bridge;
using Deifinu.App.Updates;
using Deifinu.Contracts.Protocol;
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
        using var host = new HostBridge(
            "0.1.0", () => new(), workspaces: new(Path.Combine(_cache.FullName, "workspaces")),
            editorOptions: new(() => null, () => null, () => null)
        );
        var clean = host.EditorChanges;
        void SetDrafts(string[] drafts)
        {
            var message = ProtocolJson.SerializeLine(
                RpcRequest.Create("drafts", HostBridge.EditorDirtyMethod, new { drafts })
            );
            var result = host.Handle("https://app.deifinu.local/index.html", message);
            Assert.True(ProtocolJson.ParseResponse(Assert.IsType<string>(result)).Ok);
        }
        var attached = fault == "attached";
        async Task<UpdateRestartBlocker?> Restart(DownloadedDesktopUpdate download, CancellationToken token)
        {
            var result = await DesktopUpdateRestart.TryStartHandoffCoreAsync(
                service, download, gate, desktop,
                attached
                    ? _ => Task.FromResult<(IDisposable?, HostRestartBlocker)>((null, HostRestartBlocker.TiaAttached))
                    : host.TryReserveRestartAsync,
                () => false,
                _ =>
                {
                    starts++;
                    Assert.Equal(HostRestartBlocker.RestartInProgress, host.TryReserveClose(host.EditorChanges));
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
            case "dirty":
                SetDrafts(["Synthetic screen / Click"]);
                break;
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

        if (fault == "dirty")
        {
            Assert.Equal(HostRestartBlocker.EditorUnsaved, host.TryReserveClose(clean));
            Assert.Equal(HostRestartBlocker.EditorUnsaved, host.TryNavigate(1));
            Assert.Contains("Synthetic screen / Click", host.EditorChanges.RestartWarning);
            SetDrafts([]);
        }
        // Exercise direct retry and rediscovery of an identical offer.
        if (fault != "corrupt")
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
        attached = false;
        await controller.RestartAsync();
        Assert.Equal(fault == "missing-helper" ? 2 : 1, starts);
        Assert.True(controller.State.CanRestart);
        Assert.Equal(HostRestartBlocker.None, host.TryReserveClose(host.EditorChanges));
    }
}
