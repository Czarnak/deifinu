using System.Collections.Concurrent;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Editor;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class EditorDirectImportBridgeTests : IDisposable
{
    private const string Source = "https://app.deifinu.local/index.html";
    private const string Device = "Station/HMI_RT";
    private const string Screen = Device + "/Screens/Home.screen.hmi.yml";
    private const string Original = """
        #Version: 2.0
        Screens:
          Home:
            ObjectType: HmiScreen
            Width: 800
            Height: 600
        """;
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-direct-approval-");

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void LiveApprovalBacksUpBeforeImportAndRefusesDrift(bool drift)
    {
        var source = _root.CreateSubdirectory("source").FullName;
        WriteScreen(source, Original);
        var project = Path.Combine(_root.FullName, "Draft.deifinu");
        EditorProject.Create(project, source);
        var edited = Original.Replace("Width: 800", "Width: 640", StringComparison.Ordinal);
        File.WriteAllText(Path.Combine(project, "source", Screen), edited);

        var tiaProject = Path.Combine(_root.CreateSubdirectory("Plant").FullName, "Plant.ap21_1");
        File.WriteAllText(tiaProject, "");
        var backup = Path.Combine(_root.FullName, "backup");
        var calls = new ConcurrentQueue<string>();
        var exactWorker = Guid.NewGuid();
        var run = Guid.NewGuid();
        var captureCount = 0;
        using var workers = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        workers.Lister.Result.Portals.Add(new() { ProcessId = 42, ProjectPath = tiaProject });
        workers.Handlers[WorkerMethods.SessionAttach] = (_, _) => new SessionAttachResult
        {
            ProcessId = 42,
            ProjectPath = tiaProject,
            WorkerAttachmentId = exactWorker,
            Devices = [new()
            {
                DeviceName = "Station", SoftwareName = "HMI_RT", ScreenCount = 1, IsPcStation = true,
            }],
        };
        workers.Handlers[WorkerMethods.HmiExport] = (request, _) =>
        {
            calls.Enqueue("capture");
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            Assert.True(parameters.IncludeEmptyTagTables);
            var capture = ++captureCount == 2 && drift
                ? Original.Replace("Width: 800", "Width: 900", StringComparison.Ordinal)
                : Original;
            WriteScreen(parameters.WorkFolder, capture);
            return new HmiExportResult
            {
                DeviceName = "Station",
                SoftwareName = "HMI_RT",
                DevicePath = Device,
                AvailableScreens = [new() { Name = "Home" }],
                ExportedScreens = [new() { Name = "Home", Path = Screen }],
                Manifest = WorkFolderManifest.Describe(parameters.WorkFolder),
            };
        };
        workers.Handlers["hmi.import.begin"] = (_, _) =>
        {
            calls.Enqueue("begin");
            return new { ImportId = run };
        };
        workers.Handlers["hmi.import.item"] = (request, _) =>
        {
            calls.Enqueue(File.Exists(Path.Combine(backup, "backup", Screen)) ? "import" : "missing backup");
            var parameters = request.Params!.Value;
            var file = Path.GetFileName(Screen);
            File.Copy(
                Path.Combine(parameters.GetProperty("sourceFolder").GetString()!, file),
                Path.Combine(parameters.GetProperty("workFolder").GetString()!, file)
            );
            return new { Files = new[] { file } };
        };
        HostBridge? active = null;
        HostRestartBlocker? closeAtEnd = null;
        workers.Handlers["hmi.import.end"] = (_, _) =>
        {
            closeAtEnd = active!.TryReserveClose(active.EditorChanges);
            calls.Enqueue("end");
            return new { Ended = true };
        };

        using var bridge = new HostBridge(
            "1.2.3",
            () => new(),
            () => null,
            workers: workers,
            workspaces: new TemporaryWorkspaceStore(Path.Combine(_root.FullName, "work")),
            editorOptions: new(
                () => project, () => null, () => null,
                ShowImportReview: review =>
                {
                    Assert.False(Directory.Exists(backup));
                    Assert.Equal(tiaProject, review.LiveTarget);
                    Assert.Equal(new[] { "capture" }, calls.ToArray());
                    Assert.NotNull(review.ImportDirectly);
                    var replacements = new HashSet<string>(StringComparer.Ordinal) { Screen };
                    review.ImportDirectly(replacements, backup).GetAwaiter().GetResult();
                    Assert.Throws<ProtocolException>(() =>
                    {
                        _ = review.ImportDirectly(replacements, backup);
                    });
                },
                VerifyDirectImportScreen: request =>
                    Task.FromResult<string?>(request is null ? "ready" : EditorScriptHost.VerifyScreen(request))
            )
        );
        active = bridge;
        Result(Call(bridge, HostMethods.TiaAttach, new { processId = 42 }));
        var sessionId = Result(Call(bridge, "host.editor.open")).GetProperty("project").GetProperty("sessionId");
        var target = Result(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }))
            .GetProperty("target");
        var review = Result(Call(bridge, "host.editor.reviewDirectImport", new
        {
            sessionId,
            targetId = target.GetProperty("targetId"),
            devicePath = Device,
        }));
        var status = review.GetProperty("direct").GetProperty("status").GetString();
        Assert.Equal(HostRestartBlocker.TiaOperation, closeAtEnd);
        Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
        if (drift)
        {
            Assert.Equal(new[] { "capture", "begin", "capture", "end" }, calls.ToArray());
            Assert.False(Directory.Exists(backup));
            Assert.Contains("Not started (1)", status, StringComparison.Ordinal);
        }
        else
        {
            Assert.True(new[] { "capture", "begin", "capture", "import", "end" }.SequenceEqual(calls), status);
            Assert.Equal(Original, File.ReadAllText(Path.Combine(backup, "backup", Screen)));
            Assert.Equal(edited, File.ReadAllText(Path.Combine(backup, "approved", Screen)));
            Assert.Contains("Completed and verified (1)", status, StringComparison.Ordinal);
            Assert.True(File.Exists(Path.Combine(backup, "direct-result.json")));
        }
    }

    private static void WriteScreen(string root, string source)
    {
        var path = Path.Combine(root, Screen);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, source);
    }

    private static RpcResponse Call(HostBridge host, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(host.Handle(
            Source, ProtocolJson.SerializeLine(RpcRequest.Create("editor", method, parameters))
        )!);

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    public void Dispose() => _root.Delete(recursive: true);
}
