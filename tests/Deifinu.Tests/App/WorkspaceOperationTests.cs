using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.App;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Vci;
using Deifinu.Tests.Core;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class WorkspaceOperationTests : IDisposable
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(10);
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory(
        "deifinu-workspace-lease-"
    );
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);

    public WorkspaceOperationTests()
    {
        var project = Path.Combine(_root.CreateSubdirectory("project").FullName, "Sample.ap21_1");
        _workers.Lister.Result.Portals.Add(
            new PortalInfo { ProcessId = 42, ProjectPath = project }
        );
        _workers.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            new SessionAttachResult
            {
                ProcessId = 42,
                ProjectPath = project,
                WorkerAttachmentId = Guid.NewGuid(),
                Devices =
                [
                    new LiveHmiDevice
                    {
                        DeviceName = "Panel",
                        SoftwareName = "HMI_RT",
                        ScreenCount = 1,
                    },
                ],
            };
    }

    [Fact]
    public async Task ABlockedManualPickerOwnsTheWorkspaceUntilItReturns()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        using var bridge = Bridge(() =>
        {
            entered.SetResult();
            return release.Wait(Deadline) ? null : throw new TimeoutException();
        });
        var pick = Task.Run(() => Send(bridge, "manual", HostMethods.PickVciWorkspace));
        try
        {
            await entered.Task.WaitAsync(Deadline);
            Assert.Equal("workspace-busy", Attach(bridge).Error?.Code);
        }
        finally
        {
            release.Set();
            Assert.True((await pick.WaitAsync(Deadline)).Ok);
        }

        Assert.True(Attach(bridge).Ok);
    }

    [Fact]
    public async Task AReadOwnsTheWorkspaceButKeepsThePreviousViewerAvailable()
    {
        using var entered = BlockExports();
        var screens = _root.CreateSubdirectory("offline/Panel/Screens");
        File.WriteAllText(
            Path.Combine(screens.FullName, "Main.screen.hmi.yml"),
            "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n"
        );
        var managed = _root.CreateSubdirectory("managed");
        using var bridge = Bridge(
            () => Path.Combine(_root.FullName, "offline"),
            workspaces: new(managed.FullName)
        );
        var workspace = Result(Send(bridge, "pick", HostMethods.PickVciWorkspace))
            .GetProperty("workspace");
        var selection = new
        {
            workspaceId = workspace.GetProperty("workspaceId").GetGuid(),
            selected = new[] { "Panel/Screens/Main.screen.hmi.yml" },
            excluded = Array.Empty<string>(),
            includeCompiledGraphics = false,
        };
        var session = Result(Send(bridge, "build", HostMethods.BuildVciSession, selection))
            .GetProperty("sessionId")
            .GetGuid();
        Assert.True(Attach(bridge).Ok);

        var read = Read(bridge, "read-a");
        try
        {
            Assert.True(await entered.WaitAsync(Deadline));
            Assert.Equal(
                "workspace-busy",
                Send(bridge, "pick-2", HostMethods.PickVciWorkspace).Error?.Code
            );
            Assert.Equal(
                "workspace-busy",
                Send(bridge, "build-2", HostMethods.BuildVciSession, selection).Error?.Code
            );
            Assert.Equal("workspace-busy", Attach(bridge).Error?.Code);
            Assert.True(ReadManifest(bridge, session).Ok);
        }
        finally
        {
            Cancel(bridge, "read-a");
        }
        Assert.Equal(ErrorCodes.Cancelled, (await read.WaitAsync(Deadline)).Error?.Code);
        Assert.True(ReadManifest(bridge, session).Ok);
        Assert.Single(Directory.GetDirectories(managed.FullName));
    }

    [Fact]
    public async Task ADelayedCancelCannotStopANewerRead()
    {
        using var entered = BlockExports();
        using var bridge = Bridge(() => null);
        Assert.True(Attach(bridge).Ok);
        var first = Read(bridge, "first");
        Assert.True(await entered.WaitAsync(Deadline));
        Assert.True(Result(Cancel(bridge, "first")).GetProperty("cancelled").GetBoolean());
        Assert.Equal(ErrorCodes.Cancelled, (await first.WaitAsync(Deadline)).Error?.Code);

        var second = Read(bridge, "second");
        try
        {
            Assert.True(await entered.WaitAsync(Deadline));
            Assert.False(Result(Cancel(bridge, "first")).GetProperty("cancelled").GetBoolean());
        }
        finally
        {
            Cancel(bridge, "second");
        }
        Assert.Equal(ErrorCodes.Cancelled, (await second.WaitAsync(Deadline)).Error?.Code);
    }

    [Fact]
    public async Task ATempFailureReleasesTheReadAndWorkspaceSlots()
    {
        using var entered = BlockExports();
        var attempts = 0;
        using var bridge = Bridge(
            () => null,
            () =>
                Interlocked.Increment(ref attempts) == 1
                    ? throw new IOException("Simulated unavailable temp storage.")
                    : _root.CreateSubdirectory("read-retry")
        );
        Assert.True(Attach(bridge).Ok);
        Assert.Contains(
            "Simulated unavailable temp storage",
            (await Read(bridge, "failure")).Error?.Message
        );

        var retry = Read(bridge, "retry");
        try
        {
            Assert.True(await entered.WaitAsync(Deadline));
        }
        finally
        {
            Cancel(bridge, "retry");
        }
        Assert.Equal(ErrorCodes.Cancelled, (await retry.WaitAsync(Deadline)).Error?.Code);
    }

    [Fact]
    public void AnOfflineExportCarriesNoReceiptAndKeepsTheCurrentViewer()
    {
        var archivePath = Path.Combine(_root.FullName, "receipt.deifinu");
        var fixture = CreateArchiveWorkspace();
        using var bridge = new HostBridge(
            "0.0.1",
            () => new DoctorResult(),
            () => fixture,
            new VciDesktopOptions(() => null, () => null, () => archivePath)
        );
        var workspace = Result(Send(bridge, "pick", HostMethods.PickVciWorkspace))
            .GetProperty("workspace");
        var selection = new
        {
            workspaceId = workspace.GetProperty("workspaceId").GetGuid(),
            selected = new[] { "Panel/Screens/Main.screen.hmi.yml" },
            excluded = Array.Empty<string>(),
        };
        var session = Result(Send(bridge, "build", HostMethods.BuildVciSession, selection))
            .GetProperty("sessionId")
            .GetGuid();

        var archive = Result(Send(bridge, "export", HostMethods.ExportVciSession, selection))
            .GetProperty("archive");

        Assert.Equal("receipt.deifinu", archive.GetProperty("fileName").GetString());
        Assert.True(File.Exists(archivePath));
        Assert.Equal(JsonValueKind.Null, archive.GetProperty("archiveSha256").ValueKind);
        Assert.True(ReadManifest(bridge, session).Ok);
        using var savedBundle = ZipFile.OpenRead(archivePath);
        using var manifest = JsonDocument.Parse(savedBundle.GetEntry("bundle.json")!.Open());
        Assert.False(manifest.RootElement.TryGetProperty("archiveSha256", out _));
        VciBundleAssertions.AssertProductManifest(manifest.RootElement);
    }

    [Fact]
    public void DetachingDuringTheSavedPickerCannotBindACompileToTheReplacementWorkspace()
    {
        var fixture = CreateArchiveWorkspace();
        var project = Path.Combine(_root.CreateSubdirectory("project").FullName, "Sample.ap21_1");
        VciSessionBridge? current = null;
        using var bridge = new VciSessionBridge(
            () => fixture,
            new VciDesktopOptions(
                () => null,
                () => null,
                () => null,
                PickCompiledGraphicsFolder: () =>
                {
                    current!.ReleaseLiveAttachment();
                    return fixture;
                }
            )
        );
        current = bridge;
        var attachment = Guid.NewGuid();
        bridge.ChangeLiveAttachment(attachment);
        var workspace = VciSessionDocument.ReadLive(fixture, project, ["Main"]);
        var opened = JsonSerializer.SerializeToElement(
            bridge.OpenHostWorkspace(workspace, new(attachment, project, "Panel", "HMI_RT"))
        );
        var workspaceId = opened.GetProperty("WorkspaceId").GetGuid();

        var result = bridge.PickCompiledGraphicsFolder(RpcRequest.Create(
            "pick-compiled",
            HostMethods.PickCompiledGraphicsFolder,
            new { workspaceId }
        ));

        Assert.False(result.Ok);
        Assert.Equal(ErrorCodes.InvalidRequest, result.Error?.Code);
        Assert.Equal(DesktopText.Get("SelectedVciWorkspaceUnavailable"), result.Error?.Message);
    }

    [Fact]
    public void ALiveOriginExportCarriesTheDigestOfTheSavedArchive()
    {
        var archivePath = Path.Combine(_root.FullName, "receipt.deifinu");
        var project = Path.Combine(_root.CreateSubdirectory("project").FullName, "Sample.ap21_1");
        var workspace = VciSessionDocument.ReadLive(CreateArchiveWorkspace(), project, ["Main"]);
        using var bridge = new VciSessionBridge(
            () => null,
            new VciDesktopOptions(() => null, () => null, () => archivePath)
        );
        var attachment = Guid.NewGuid();
        bridge.ChangeLiveAttachment(attachment);
        var opened = JsonSerializer.SerializeToElement(
            bridge.OpenHostWorkspace(workspace, new(attachment, project, "Panel", "HMI_RT"))
        );
        var request = RpcRequest.Create(
            "export",
            HostMethods.ExportVciSession,
            new
            {
                workspaceId = opened.GetProperty("WorkspaceId").GetGuid(),
                selected = new[] { "Main" },
                excluded = Array.Empty<string>(),
            }
        );
        var archive = Result(bridge.Export(request)).GetProperty("archive");

        Assert.Equal(
            Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(archivePath))),
            archive.GetProperty("archiveSha256").GetString()
        );
        using var savedBundle = ZipFile.OpenRead(archivePath);
        using var manifest = JsonDocument.Parse(savedBundle.GetEntry("bundle.json")!.Open());
        Assert.False(manifest.RootElement.TryGetProperty("archiveSha256", out _));
        VciBundleAssertions.AssertProductManifest(manifest.RootElement);
    }

    [Fact]
    public void CancellationDuringViewerBuildDiscardsOnlyTheCandidateLease()
    {
        var fixture = CreateArchiveWorkspace();
        var managed = _root.CreateSubdirectory("managed");
        var clock = new LeaseClock();
        using var bridge = new VciSessionBridge(() => fixture, null, new(managed.FullName, clock));
        var workspace = Result(bridge.PickWorkspace(RpcRequest.Create("pick", HostMethods.PickVciWorkspace)))
            .GetProperty("workspace");
        var selection = new
        {
            workspaceId = workspace.GetProperty("workspaceId").GetGuid(),
            selected = new[] { "Panel/Screens/Main.screen.hmi.yml" },
            excluded = Array.Empty<string>(),
        };
        var prior = Result(bridge.Build(RpcRequest.Create("first", HostMethods.BuildVciSession, selection)))
            .GetProperty("sessionId").GetGuid();
        var lease = Assert.Single(Directory.GetDirectories(managed.FullName));

        // Cancel after admission, while acquiring the candidate lease. For a VCI-only
        // preview the next cancellation check is immediately before viewer adoption.
        clock.OnOpen = bridge.PreventPublication;
        var cancelled = bridge.Build(RpcRequest.Create("second", HostMethods.BuildVciSession, selection));
        Assert.Equal(ErrorCodes.Cancelled, cancelled.Error?.Code);
        Assert.Equal(lease, Assert.Single(Directory.GetDirectories(managed.FullName)));
        Assert.True(bridge.ReadFile(RpcRequest.Create(
            "manifest", HostMethods.ReadVciSessionFile, new { sessionId = prior, path = "bundle.json" }
        )).Ok);
    }

    private sealed class LeaseClock : TimeProvider
    {
        public Action? OnOpen { get; set; }

        public override DateTimeOffset GetUtcNow()
        {
            OnOpen?.Invoke();
            return base.GetUtcNow();
        }
    }

    [Fact]
    public void ReplacingTheViewerReleasesItsLeaseAndRejectsAnArchiveWithinTheStore()
    {
        var fixture = CreateArchiveWorkspace();
        var managed = _root.CreateSubdirectory("managed");
        string? archive = null;
        using (
            var bridge = new HostBridge(
                "0.0.1",
                () => new DoctorResult(),
                () => fixture,
                new VciDesktopOptions(() => null, () => null, () => archive),
                workspaces: new(managed.FullName)
            )
        )
        {
            var workspace = Result(Send(bridge, "pick", HostMethods.PickVciWorkspace))
                .GetProperty("workspace");
            var selection = new
            {
                workspaceId = workspace.GetProperty("workspaceId").GetGuid(),
                selected = new[] { "Panel/Screens/Main.screen.hmi.yml" },
                excluded = Array.Empty<string>(),
            };
            Result(Send(bridge, "build", HostMethods.BuildVciSession, selection));
            var original = Assert.Single(Directory.GetDirectories(managed.FullName));
            archive = Path.Combine(original, "keep.deifinu");
            var export = Send(bridge, "export", HostMethods.ExportVciSession, selection);
            Assert.Equal(ErrorCodes.InvalidRequest, export.Error?.Code);
            Assert.False(File.Exists(archive));

            var replacement = Result(
                    Send(bridge, "replace", HostMethods.BuildVciSession, selection)
                )
                .GetProperty("sessionId")
                .GetGuid();
            Assert.False(Directory.Exists(original));
            Assert.Single(Directory.GetDirectories(managed.FullName));
            Assert.True(ReadManifest(bridge, replacement).Ok);
        }

        Assert.Empty(Directory.GetDirectories(managed.FullName));
        Assert.True(Directory.Exists(fixture));
    }

    [Fact]
    public void PickingALocalWorkspaceReleasesThePreviousLiveExportLease()
    {
        var managed = new TemporaryWorkspaceStore(_root.CreateSubdirectory("managed").FullName);
        using var live = managed.Open();
        var project = Path.Combine(_root.FullName, "project", "Sample.ap21_1");
        var liveDocument = VciSessionDocument.ReadLive(
            CreateArchiveWorkspace(live.Payload),
            project,
            ["Main"]
        );
        var picked = CreateArchiveWorkspace();
        using var bridge = new VciSessionBridge(() => picked, null, managed);
        var attachment = Guid.NewGuid();
        bridge.ChangeLiveAttachment(attachment);
        bridge.OpenHostWorkspace(liveDocument, new(attachment, project, "Panel", "HMI_RT"), live);

        Assert.True(live.Payload.Exists);
        var response = bridge.PickWorkspace(
            RpcRequest.Create("pick", HostMethods.PickVciWorkspace)
        );
        Assert.True(response.Ok, response.Error?.Message);
        Assert.False(Directory.Exists(live.Payload.FullName));
        Assert.True(Directory.Exists(picked));
    }

    [Fact]
    public async Task ClosingTheHostDuringTheExportPickerLeavesNoArchive()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var archive = Path.Combine(_root.FullName, "late.deifinu");
        var screens = _root.CreateSubdirectory("offline/Panel/Screens");
        File.WriteAllText(
            Path.Combine(screens.FullName, "Main.screen.hmi.yml"),
            "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n"
        );
        var options = new VciDesktopOptions(
            () => null,
            () => null,
            () =>
            {
                entered.SetResult();
                return release.Wait(Deadline) ? archive : throw new TimeoutException();
            }
        );
        using var bridge = new HostBridge(
            "0.0.1",
            () => new DoctorResult(),
            () => Path.Combine(_root.FullName, "offline"),
            options
        );
        var workspace = Result(Send(bridge, "pick", HostMethods.PickVciWorkspace))
            .GetProperty("workspace");
        var selection = new
        {
            workspaceId = workspace.GetProperty("workspaceId").GetGuid(),
            selected = new[] { "Panel/Screens/Main.screen.hmi.yml" },
            excluded = Array.Empty<string>(),
        };
        var export = Task.Run(() =>
            Send(bridge, "export", HostMethods.ExportVciSession, selection)
        );
        try
        {
            await entered.Task.WaitAsync(Deadline);
            bridge.Dispose();
        }
        finally
        {
            release.Set();
        }
        Assert.Equal(ErrorCodes.Cancelled, (await export.WaitAsync(Deadline)).Error?.Code);
        Assert.False(File.Exists(archive));
    }

    [Fact]
    public async Task ClosingTheHostCancelsBeforeWorkspacePublication()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        using var bridge = Bridge(
            () => null,
            () =>
            {
                entered.SetResult();
                return release.Wait(Deadline)
                    ? _root.CreateSubdirectory("read-close")
                    : throw new TimeoutException();
            }
        );
        Assert.True(Attach(bridge).Ok);
        var read = Read(bridge, "closing");
        try
        {
            await entered.Task.WaitAsync(Deadline);
            bridge.Dispose();
        }
        finally
        {
            release.Set();
        }
        Assert.Equal(ErrorCodes.Cancelled, (await read.WaitAsync(Deadline)).Error?.Code);
        Assert.False(Directory.Exists(Path.Combine(_root.FullName, "read-close")));
    }

    private SemaphoreSlim BlockExports()
    {
        var entered = new SemaphoreSlim(0);
        _workers.Handlers[WorkerMethods.HmiExport] = (_, context) =>
        {
            entered.Release();
            if (!context.Cancellation.WaitHandle.WaitOne(Deadline))
            {
                throw new TimeoutException();
            }
            context.Cancellation.ThrowIfCancellationRequested();
            throw new InvalidOperationException("The fake export should have been cancelled.");
        };
        return entered;
    }

    private string CreateArchiveWorkspace(DirectoryInfo? workspace = null)
    {
        workspace ??= _root.CreateSubdirectory("archive-workspace");
        var screens = workspace.CreateSubdirectory("Panel/Screens");
        File.WriteAllText(
            Path.Combine(screens.FullName, "Main.screen.hmi.yml"),
            "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n"
        );
        return workspace.FullName;
    }

    private HostBridge Bridge(
        Func<string?> pick,
        Func<DirectoryInfo>? createLiveWorkspace = null,
        TemporaryWorkspaceStore? workspaces = null
    ) =>
        new(
            "0.0.1",
            () => new DoctorResult(),
            pick,
            workers: _workers,
            createLiveWorkspace: createLiveWorkspace,
            workspaces: workspaces
        );

    private static Task<RpcResponse> Read(HostBridge bridge, string id) =>
        Task.Run(() =>
            Send(bridge, id, HostMethods.TiaRead, new { device = "Panel", allScreens = true })
        );

    private static RpcResponse Attach(HostBridge bridge) =>
        Send(bridge, "attach", HostMethods.TiaAttach, new { processId = 42 });

    private static RpcResponse Cancel(HostBridge bridge, string id) =>
        Send(bridge, "cancel", HostMethods.TiaCancelRead, new { requestId = id });

    private static RpcResponse ReadManifest(HostBridge bridge, Guid sessionId) =>
        Send(
            bridge,
            "manifest",
            HostMethods.ReadVciSessionFile,
            new { sessionId, path = "bundle.json" }
        );

    private static RpcResponse Send(
        HostBridge bridge,
        string id,
        string method,
        object? parameters = null
    ) =>
        ProtocolJson.ParseResponse(
            bridge.Handle(
                AppOrigin.StartPage,
                ProtocolJson.SerializeLine(RpcRequest.Create(id, method, parameters))
            )!
        );

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }
}
