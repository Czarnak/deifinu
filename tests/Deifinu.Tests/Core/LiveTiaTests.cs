using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class LiveTiaTests : IDisposable
{
    private const string Project = @"C:\Projects\Plant\Plant.ap21_1";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-live-tia-");
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private readonly List<HmiExportParams> _calls = [];

    [Fact]
    public async Task ScreensAreListedWithoutExportingAnything()
    {
        var managedRoot = Path.Combine(_root.FullName, "workspaces");
        var store = new TemporaryWorkspaceStore(managedRoot);
        string? workFolder = null;
        _workers.Handlers[WorkerMethods.HmiExport] = (request, _) =>
        {
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            _calls.Add(parameters);
            workFolder = parameters.WorkFolder;
            Assert.StartsWith(managedRoot + Path.DirectorySeparatorChar, workFolder);
            Assert.Empty(Directory.EnumerateFileSystemEntries(parameters.WorkFolder));
            var result = new HmiExportResult { DeviceName = "TH-1", SoftwareName = "HMI_RT_1" };
            result.AvailableScreens.Add(new LiveScreen { Name = "Main", Group = "" });
            result.AvailableScreens.Add(new LiveScreen { Name = "Popup", Group = "PopUp/Small" });
            result.Manifest = WorkFolderManifest.Describe(parameters.WorkFolder);
            return result;
        };
        using var client = new WorkerClient(_workers);

        var screens = await LiveTia.ListScreensAsync(
            client,
            42,
            Project,
            "HMI_RT_1",
            workspaces: store
        );

        Assert.Equal(["Main", "Popup"], screens.Select(screen => screen.Name));
        Assert.Equal("PopUp/Small", screens[1].Group);
        var call = Assert.Single(_calls);
        Assert.Equal((42, Project, "HMI_RT_1"), (call.ProcessId, call.ProjectPath, call.Device));
        Assert.False(call.AllScreens || call.Tags || call.Scripts);
        Assert.Empty(call.Screens);
        Assert.False(Directory.Exists(workFolder), "The empty work folder is removed again.");
        Assert.Empty(Directory.EnumerateDirectories(managedRoot));
    }

    [Fact]
    public async Task TheOpenProjectIsTakenFromThePortalList()
    {
        _workers.Lister.Result.Portals.Add(
            new PortalInfo
            {
                ProcessId = 42,
                ProjectPath = Project,
                Mode = "WithUserInterface",
            }
        );
        using var client = new WorkerClient(_workers);

        Assert.Equal(Project, await LiveTia.OpenProjectAsync(client, 42));
    }

    [Fact]
    public async Task APortalWithoutProjectIsRefused()
    {
        _workers.Lister.Result.Portals.Add(
            new PortalInfo { ProcessId = 42, Mode = "WithUserInterface" }
        );
        using var client = new WorkerClient(_workers);

        var error = await Assert.ThrowsAsync<WorkerRemoteException>(() =>
            LiveTia.OpenProjectAsync(client, 42)
        );

        Assert.Equal(ErrorCodes.TargetNotFound, error.Code);
        Assert.Contains("has no project open", error.Message);
    }

    [Fact]
    public async Task AnUnknownPortalIsRefused()
    {
        using var client = new WorkerClient(_workers);

        var error = await Assert.ThrowsAsync<WorkerRemoteException>(() =>
            LiveTia.OpenProjectAsync(client, 7)
        );

        Assert.Equal(ErrorCodes.TargetNotFound, error.Code);
        Assert.Contains("process ID 7", error.Message);
    }

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }
}
