using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Editor;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Vci.ImportPlanning;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Xunit;
using Xunit.Abstractions;

namespace Deifinu.Tests.App;

public sealed class EditorDirectImportBridgeTests(ITestOutputHelper log) : IDisposable
{
    private const string Source = "https://app.deifinu.local/index.html";
    private const string Device = "Station/HMI_RT";
    private const string Screen = Device + "/Screens/Home.screen.hmi.yml";
    private const string Next = Device + "/Screens/Next.screen.hmi.yml";
    private const string Module = Device + "/Screens/Next.screen.VirtualEventModule.hmi.js";
    private const string TagPath = Device + "/HMI tags/Local.hmi.yml";
    private const string ScriptPath = Device + "/Scripts/Probe.hmi.yml";
    private const string ScriptBody = Device + "/Scripts/Probe.hmi.js";
    private const string Script = """
        #Version: 2.0
        #DirectExport
        ScriptModules:
          Probe:
            ObjectType: HmiScriptModule
            ScriptFile: Probe.hmi.js
        """;
    private const string Tags = """
        #Version: 2.0
        #DirectExport

        TagTables:
          Local:
            ObjectType: TagTable
            SimpleTags:
              Connection:
                ObjectType: HmiSimpleTag
                DataType: Bool
                Connection: ''
                InitialValue: True
        """;
    private const string Original = """
        #Version: 2.0
        Screens:
          Home:
            ObjectType: HmiScreen
            Width: 800
            Height: 600
        """;
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-direct-approval-");

    [Fact]
    public void DesktopVerifierRejectsMalformedPreflightAndRecognizesMatchingReadback()
    {
        var screen = new { source = Original, sourceStem = "Home" };
        using var preflight = Verify(new
        {
            expectedOnly = true,
            expected = new { screen.source, screen.sourceStem, eventModule = "export function Load( {" },
        });
        Assert.False(preflight.RootElement.GetProperty("equal").GetBoolean());
        Assert.Contains(
            preflight.RootElement.GetProperty("differences").EnumerateArray(),
            difference => difference.GetProperty("code").GetString() == "expected_verification_unavailable"
        );

        using var readback = Verify(new { expected = screen, actual = screen });
        Assert.Equal("Home", readback.RootElement.GetProperty("screen").GetString());
        Assert.True(readback.RootElement.GetProperty("equal").GetBoolean());
        Assert.Empty(readback.RootElement.GetProperty("differences").EnumerateArray());

        static JsonDocument Verify(object input) =>
            JsonDocument.Parse(DesktopScreenVerifier.VerifyScreen(JsonSerializer.Serialize(input)));
    }

    [Theory]
    [InlineData(false, null)]
    [InlineData(true, null)]
    [InlineData(false, "not ready")]
    [InlineData(false, "invalid second screen")]
    [InlineData(false, "preflight unavailable")]
    [InlineData(false, "preflight canceled")]
    [InlineData(false, "preflight ready only")]
    [InlineData(false, "incomplete capture")]
    [InlineData(false, "modified capture")]
    [InlineData(false, "changed checked plan")]
    [InlineData(false, "backup failed")]
    [InlineData(false, "oversized plan")]
    [InlineData(false, "preflight unsupported")]
    [InlineData(false, "no receipts")]
    [InlineData(false, "wrong session")]
    [InlineData(false, "swapped receipts")]
    [InlineData(false, "invalid staged input")]
    [InlineData(false, "tag merge")]
    [InlineData(false, "mixed items")]
    [InlineData(false, "script readback mismatch")]
    [InlineData(false, "changed staged item")]
    [InlineData(false, "changed durable plan")]
    [InlineData(false, "changed plan during readback")]
    [InlineData(false, "changed checked input")]
    [InlineData(false, "changed checked backup")]
    [InlineData(false, "changed durable input")]
    [InlineData(false, "changed durable backup")]
    [InlineData(false, "lost begin")]
    [InlineData(false, "malformed begin")]
    [InlineData(false, "wrong begin id")]
    [InlineData(false, "duplicate begin")]
    [InlineData(false, "failed end")]
    [InlineData(false, "wrong end id")]
    [InlineData(false, "duplicate end")]
    [InlineData(false, "report failure")]
    [InlineData(false, "worker loss")]
    [InlineData(false, "changed readback")]
    [InlineData(false, "comparator exception")]
    [InlineData(false, "contaminated comparison")]
    [InlineData(false, "malformed")]
    [InlineData(false, "no answer")]
    [InlineData(false, "unsupported")]
    [InlineData(false, "null difference")]
    [InlineData(false, "wrong screen")]
    [InlineData(false, "missing screen")]
    [InlineData(false, "duplicate verdict")]
    [InlineData(false, "unsupported shape")]
    public void LiveApprovalStopsOnDriftOrUnverifiedReadback(bool drift, string? failure)
    {
        var source = _root.CreateSubdirectory("source").FullName;
        var includeScript = failure is "mixed items" or "script readback mismatch";
        var includeTags = failure == "tag merge" || includeScript;
        var next = Original.Replace("Home:", "Next:", StringComparison.Ordinal);
        if (failure == "invalid second screen")
            next += "\n    ScriptModules:\n      VirtualEventModule:\n        ObjectType: HmiScriptModule\n        ScriptFile: Next.screen.VirtualEventModule.hmi.js\n"
                + "    EventHandlers:\n      Handler:\n        ObjectType: HmiScriptEventHandler\n        EventName: Loaded\n        Script: VirtualEventModule.Load\n";
        void WriteTarget(string folder, string home)
        {
            WriteScreen(folder, home);
            if (includeTags)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(folder, TagPath))!);
                File.WriteAllText(Path.Combine(folder, TagPath), Tags);
            }
            if (includeScript)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(folder, ScriptPath))!);
                File.WriteAllText(Path.Combine(folder, ScriptPath), Script);
                File.WriteAllText(Path.Combine(folder, ScriptBody), "export function read() { return 1; }");
            }
            if (failure is not null)
                File.WriteAllText(Path.Combine(folder, Next), next);
            if (failure == "invalid second screen")
                File.WriteAllText(Path.Combine(folder, Module), "export function Load() {}");
        }
        WriteTarget(source, Original);
        var project = Path.Combine(_root.FullName, "Draft.deifinu");
        EditorProject.Create(project, source);
        var edited = Original.Replace("Width: 800", "Width: 640", StringComparison.Ordinal);
        File.WriteAllText(Path.Combine(project, "source", Screen), edited);
        if (includeTags)
            File.WriteAllText(Path.Combine(project, "source", TagPath), Tags.Replace("True", "False", StringComparison.Ordinal));
        if (includeScript)
            File.WriteAllText(Path.Combine(project, "source", ScriptBody), "export function read() { return 2; }");
        if (failure is not null)
        {
            if (failure == "invalid second screen")
                File.WriteAllText(Path.Combine(project, "source", Module), "export function Load( {");
            File.WriteAllText(Path.Combine(project, "source", Next), next.Replace("Width: 800", "Width: 640", StringComparison.Ordinal));
        }

        var tiaProject = Path.Combine(_root.CreateSubdirectory("Plant").FullName, "Plant.ap21_1");
        File.WriteAllText(tiaProject, "");
        var backup = Path.Combine(_root.FullName, "backup");
        var calls = new ConcurrentQueue<string>();
        var exactWorker = Guid.NewGuid();
        var run = Guid.NewGuid();
        DirectImportBatch? batch = null;
        var captureCount = 0;
        var checkedScreens = new List<string>();
        string? reviewId = null;
        string? secondFile = null;
        string? checkedHandoff = null;
        string? changedPackage = null;
        using var workers = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        workers.Lister.Result.Portals.Add(new() { ProcessId = 42, ProjectPath = tiaProject });
        workers.Handlers[WorkerMethods.SessionAttach] = (_, _) => new SessionAttachResult
        {
            ProcessId = 42,
            ProjectPath = tiaProject,
            WorkerAttachmentId = exactWorker,
            Devices = [new()
            {
                DeviceName = "Station", SoftwareName = "HMI_RT", ScreenCount = failure is null ? 1 : 2, IsPcStation = true,
            }],
        };
        workers.Handlers[WorkerMethods.HmiExport] = (request, _) =>
        {
            calls.Enqueue("capture");
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            batch?.StartCapture(parameters.WorkFolder);
            Assert.True(parameters.IncludeEmptyTagTables);
            var capture = ++captureCount == 2 && drift
                ? Original.Replace("Width: 800", "Width: 900", StringComparison.Ordinal)
                : Original;
            WriteTarget(parameters.WorkFolder, capture);
            var result = new HmiExportResult
            {
                IsModified = captureCount == 2 && failure == "modified capture",
                DeviceName = "Station",
                SoftwareName = "HMI_RT",
                DevicePath = Device,
                AvailableScreens = [new() { Name = "Home" }],
                ExportedScreens = [new() { Name = "Home", Path = Screen }],
                Manifest = WorkFolderManifest.Describe(parameters.WorkFolder),
            };
            if (failure is not null)
            {
                result.AvailableScreens.Add(new() { Name = "Next" });
                if (captureCount != 2 || failure != "incomplete capture")
                    result.ExportedScreens.Add(new() { Name = "Next", Path = Next });
            }
            batch?.ConfirmCapture();
            return result;
        };
        workers.Handlers["hmi.import.begin"] = (request, _) =>
        {
            calls.Enqueue("begin");
            var begin = ProtocolJson.ReadParams<DirectImportBeginParams>(request);
            checkedHandoff = Path.Combine(begin.WorkFolder, "checked");
            changedPackage = failure switch
            {
                "changed checked input" => Path.Combine(checkedHandoff, "approved", Next),
                "changed checked backup" => Path.Combine(checkedHandoff, "backup", Next),
                "changed durable input" => Path.Combine(backup, "approved", Next),
                "changed durable backup" => Path.Combine(backup, "backup", Next),
                _ => null,
            };
            run = begin.ImportId;
            Assert.NotEqual(Guid.Empty, run);
            batch = new(run, begin.WorkFolder, begin.Items);
            if (failure == "lost begin") throw new WorkerRequestException(ErrorCodes.InternalError, "Begin reply lost.");
            if (failure == "malformed begin") return new { ImportId = "malformed" };
            if (failure == "wrong begin id") return new { ImportId = Guid.NewGuid() };
            if (failure == "duplicate begin")
                return JsonSerializer.Deserialize<JsonElement>($$"""{"importId":"{{Guid.Empty}}","importId":"{{run}}"}""");
            return new { ImportId = run };
        };
        if (failure != "preflight unsupported")
            workers.Handlers["hmi.import.preflight"] = (request, _) =>
            {
                calls.Enqueue("preflight");
                var parameters = ProtocolJson.ReadParams<DirectImportPreflightParams>(request);
                if (failure == "changed staged item")
                    secondFile = Path.Combine(parameters.Items[1].SourceFolder, parameters.Items[1].MainFile);
                if (failure == "invalid staged input")
                    File.AppendAllText(Path.Combine(parameters.Items[1].SourceFolder, parameters.Items[1].MainFile), "\n# changed");
                var receipts = batch!.Preflight(parameters);
                if (failure == "changed checked plan")
                    File.WriteAllText(Path.Combine(checkedHandoff!, "plan.json"), "{}");
                if (failure == "swapped receipts") Array.Reverse(receipts);
                return new
                {
                    ImportId = failure == "wrong session" ? Guid.NewGuid() : run,
                    Receipts = failure == "no receipts" ? null : receipts,
                };
            };
        workers.Handlers["hmi.import.item"] = (request, _) =>
            batch!.Apply(ProtocolJson.ReadParams<DirectImportItemParams>(request), (target, input, output, confirmFiles) =>
            {
                confirmFiles();
                calls.Enqueue(File.Exists(Path.Combine(backup, "backup", Screen)) ? "import" : "missing backup");
                var files = Directory.GetFiles(input);
                foreach (var file in files)
                    File.Copy(file, Path.Combine(output, Path.GetFileName(file)));
                if (target.Kind == "tagTable")
                {
                    var table = Path.Combine(output, target.MainFile);
                    File.WriteAllText(table, VciTagTableText.ToVciForm(File.ReadAllText(table), target.Name));
                }
                if (failure == "script readback mismatch" && target.Kind == "script")
                    File.WriteAllText(Path.Combine(output, Path.GetFileName(ScriptBody)), "export function read() { return 3; }");
                var manifest = WorkFolderManifest.Describe(output);
                if (failure == "changed plan during readback")
                    File.AppendAllText(Path.Combine(checkedHandoff!, "plan.json"), " ");
                if (failure == "changed readback")
                    File.AppendAllText(Path.Combine(output, target.MainFile), "\n# changed after export");
                if (failure == "contaminated comparison")
                {
                    var comparison = Directory.CreateDirectory(Path.Combine(output, "..", "compare0000"));
                    File.WriteAllText(Path.Combine(comparison.FullName, "unexpected.txt"), "not from TIA");
                }
                return manifest;
            });
        HostBridge? active = null;
        HostRestartBlocker? closeAtEnd = null;
        workers.Handlers["hmi.import.end"] = (request, _) =>
        {
            closeAtEnd = active!.TryReserveClose(active.EditorChanges);
            calls.Enqueue("end");
            Assert.Equal(run, ProtocolJson.ReadParams<DirectImportEndParams>(request).ImportId);
            if (failure == "report failure") File.WriteAllText(Path.Combine(backup, "direct-result.json"), "preserve");
            if (failure == "duplicate end")
                return JsonSerializer.Deserialize<JsonElement>($$"""{"ended":false,"ended":true,"importId":"{{run}}"}""");
            return new { Ended = failure != "failed end", ImportId = failure == "wrong end id" ? Guid.NewGuid() : run };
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
                    reviewId = review.Plan.PlanId;
                    var replacements = new HashSet<string>(StringComparer.Ordinal) { Screen };
                    if (failure is not null) replacements.Add(Next);
                    if (includeTags) replacements.Add(TagPath);
                    if (includeScript) replacements.Add(ScriptPath);
                    if (failure == "backup failed") File.WriteAllText(backup, "occupied");
                    if (failure == "not ready")
                    {
                        var error = Assert.Throws<InvalidOperationException>(() =>
                        {
                            _ = review.ImportDirectly(replacements, backup).GetAwaiter().GetResult();
                        });
                        Assert.Contains("comparator is unavailable", error.Message);
                        return;
                    }
                    review.ImportDirectly(replacements, backup).GetAwaiter().GetResult();
                    Assert.Throws<ProtocolException>(() =>
                    {
                        _ = review.ImportDirectly(replacements, backup);
                    });
                },
                VerifyDirectImportScreen: request =>
                {
                    if (request is null) return Task.FromResult<string?>(failure == "not ready" ? "unsupported" : "ready");
                    using var input = JsonDocument.Parse(request);
                    if (input.RootElement.TryGetProperty("expectedOnly", out var check) && check.GetBoolean())
                    {
                        checkedScreens.Add(input.RootElement.GetProperty("expected").GetProperty("sourceStem").GetString()!);
                        if (failure == "preflight canceled" && checkedScreens.Count == 2)
                            return Task.FromCanceled<string?>(new CancellationToken(canceled: true));
                        if (failure == "oversized plan" && checkedScreens.Count == 1)
                        {
                            using var file = File.OpenWrite(Path.Combine(checkedHandoff!, "plan.json"));
                            file.SetLength(16 * 1024 * 1024 + 1);
                        }
                        return Task.FromResult<string?>(failure switch
                        {
                            "preflight unavailable" => null,
                            "preflight ready only" => "ready",
                            _ => DesktopScreenVerifier.VerifyScreen(request),
                        });
                    }
                    if (failure == "changed staged item") File.AppendAllText(secondFile!, "\n# changed after preflight");
                    if (failure == "changed durable plan") File.AppendAllText(Path.Combine(backup, "plan.json"), " ");
                    if (changedPackage is not null) File.AppendAllText(changedPackage, "\n# changed after preflight");
                    if (failure == "comparator exception")
                        throw new InvalidOperationException("Screen comparison failed.");
                    if (failure == "worker loss")
                    {
                        workers.Current.Kill();
                        return Task.FromResult<string?>(null);
                    }
                    return Task.FromResult<string?>(failure switch
                    {
                        "malformed" => "{",
                        "no answer" => null,
                        "unsupported" => """{"screen":"Home","equal":false,"differences":[{"code":"actual_verification_unavailable","message":"Unsupported binding."}]}""",
                        "null difference" => """{"screen":"Home","equal":false,"differences":[null]}""",
                        "wrong screen" => """{"screen":"Other","equal":true,"differences":[]}""",
                        "missing screen" => """{"equal":true,"differences":[]}""",
                        "duplicate verdict" => """{"screen":"Home","equal":false,"equal":true,"differences":[]}""",
                        "unsupported shape" => """{"screen":"Home","equal":true,"differences":[],"unsupported":true}""",
                        _ => DesktopScreenVerifier.VerifyScreen(request),
                    });
                }
            )
        );
        active = bridge;
        Result(Call(bridge, HostMethods.TiaAttach, new { processId = 42 }));
        var sessionId = Result(Call(bridge, "host.editor.open")).GetProperty("project").GetProperty("sessionId");
        var target = Result(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }))
            .GetProperty("target");
        using var operations = new Activity("Direct import").Start();
        var review = Result(Call(bridge, "host.editor.reviewDirectImport", new
        {
            sessionId,
            targetId = target.GetProperty("targetId"),
            devicePath = Device,
        }));
        if (failure == "not ready")
        {
            Assert.Equal(new[] { "capture" }, calls.ToArray());
            Assert.False(Directory.Exists(backup));
            return;
        }
        var status = review.GetProperty("direct").GetProperty("status").GetString();
        if (failure == "worker loss")
            Assert.Null(closeAtEnd);
        else
            Assert.Equal(HostRestartBlocker.TiaOperation, closeAtEnd);
        if (failure is "lost begin" or "malformed begin" or "wrong begin id" or "duplicate begin")
        {
            Assert.Equal(new[] { "capture", "begin", "end" }, calls.ToArray());
            Assert.False(Directory.Exists(backup));
            Assert.Contains("Not started (2)", status, StringComparison.Ordinal);
            Assert.True(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }).Ok);
            Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
            return;
        }
        if (failure is "failed end" or "wrong end id" or "duplicate end" or "report failure" or "worker loss")
        {
            var report = Path.Combine(backup, "direct-result.json");
            Assert.Equal(Original, File.ReadAllText(Path.Combine(backup, "backup", Screen)));
            Assert.Equal(edited, File.ReadAllText(Path.Combine(backup, "approved", Screen)));
            if (failure == "report failure")
            {
                Assert.Equal("preserve", File.ReadAllText(report));
                Assert.Contains("result file could not be written", status, StringComparison.Ordinal);
                Assert.Contains("Completed and verified (2)", status, StringComparison.Ordinal);
                Assert.True(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }).Ok);
                Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
                return;
            }
            Assert.Contains("could not confirm", status, StringComparison.Ordinal);
            Assert.False(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }).Ok);
            Assert.False(Call(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
            Assert.Contains("close and reopen Deifinu", status, StringComparison.Ordinal);
            using var file = JsonDocument.Parse(File.ReadAllBytes(report));
            var saved = file.RootElement;
            Assert.NotEqual(JsonValueKind.Null, saved.GetProperty("releaseError").ValueKind);
            if (failure == "worker loss")
            {
                Assert.Equal(1, workers.Starts);
                Assert.Equal(1, calls.Count(call => call == "import"));
                Assert.Equal(Screen, saved.GetProperty("failed").GetString());
                Assert.Equal(Next, Assert.Single(saved.GetProperty("notStarted").EnumerateArray()).GetString());
            }
            else
            {
                Assert.Equal(2, saved.GetProperty("completed").GetArrayLength());
                Assert.Contains("reconcile", status, StringComparison.Ordinal);
            }
            Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
            return;
        }
        if (failure == "script readback mismatch")
        {
            Assert.Equal(["capture", "begin", "capture", "preflight", "import", "import", "end"], calls.ToArray());
            using var result = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(backup, "direct-result.json")));
            var report = result.RootElement;
            Assert.Equal(TagPath, Assert.Single(report.GetProperty("completed").EnumerateArray()).GetString());
            Assert.Equal(ScriptPath, report.GetProperty("failed").GetString());
            Assert.Equal([Screen, Next], report.GetProperty("notStarted").EnumerateArray().Select(value => value.GetString()));
            Assert.Equal("The JavaScript for 'Probe' differs.", report.GetProperty("error").GetString());
            Assert.False(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }).Ok);
            Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
            return;
        }
        if (includeTags || (failure is null && !drift))
        {
            var bytes = File.ReadAllBytes(Path.Combine(backup, "plan.json"));
            using var approved = JsonDocument.Parse(bytes);
            using var result = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(backup, "direct-result.json")));
            var approvedId = approved.RootElement.GetProperty("planId").GetString();
            Assert.NotEqual(reviewId, approvedId);
            Assert.Equal(approvedId, result.RootElement.GetProperty("planId").GetString());
            Assert.Equal(reviewId, result.RootElement.GetProperty("reviewPlanId").GetString());
            Assert.Equal(VciImportFileHashes.Digest(bytes), result.RootElement.GetProperty("planDigest").GetString());
            string[] ordered = includeScript ? [TagPath, ScriptPath, Screen, Next] : includeTags ? [TagPath, Screen, Next] : [Screen];
            Assert.Equal(ordered, result.RootElement.GetProperty("completed").EnumerateArray().Select(value => value.GetString()));
            Assert.Empty(result.RootElement.GetProperty("notStarted").EnumerateArray());
            Assert.Equal(JsonValueKind.Null, result.RootElement.GetProperty("error").ValueKind);
            AssertReadCounts(operations, ordered.Length);
        }
        if (drift)
        {
            Assert.Equal(new[] { "capture", "begin", "capture", "end" }, calls.ToArray());
            Assert.False(Directory.Exists(backup));
            Assert.Contains("Not started (1)", status, StringComparison.Ordinal);
        }
        else if (failure is "invalid second screen" or "preflight unavailable" or "preflight ready only" or "preflight canceled"
            or "incomplete capture" or "modified capture" or "preflight unsupported" or "oversized plan")
        {
            Assert.Equal(new[] { "capture", "begin", "capture", "end" }, calls.ToArray());
            Assert.Contains("Not started (2)", status, StringComparison.Ordinal);
            if (failure is "invalid second screen" or "preflight canceled") Assert.Equal(["Home", "Next"], checkedScreens);
            if (failure == "preflight canceled")
            {
                Assert.False(Directory.Exists(backup));
                Assert.True(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }).Ok);
            }
            if (failure == "incomplete capture") Assert.Contains("full fresh TIA capture", status, StringComparison.Ordinal);
            if (failure == "oversized plan") Assert.Contains("too large", status, StringComparison.Ordinal);
        }
        else if (failure is "backup failed" or "no receipts" or "wrong session" or "swapped receipts"
            or "invalid staged input" or "changed checked plan")
        {
            Assert.Equal(new[] { "capture", "begin", "capture", "preflight", "end" }, calls.ToArray());
            Assert.Contains("Not started (2)", status, StringComparison.Ordinal);
            if (failure == "backup failed") Assert.Equal("occupied", File.ReadAllText(backup));
        }
        else if (includeTags)
        {
            var count = includeScript ? 4 : 3;
            Assert.Equal(["capture", "begin", "capture", "preflight", .. Enumerable.Repeat("import", count), "end"], calls.ToArray());
            Assert.Contains($"Completed and verified ({count})", status, StringComparison.Ordinal);
            Assert.Equal(Tags, File.ReadAllText(Path.Combine(backup, "backup", TagPath)));
            if (includeScript)
                Assert.Equal("export function read() { return 1; }", File.ReadAllText(Path.Combine(backup, "backup", ScriptBody)));
        }
        else if (failure is "changed staged item" or "changed durable plan" || changedPackage is not null)
        {
            Assert.Equal(new[] { "capture", "begin", "capture", "preflight", "import", "end" }, calls.ToArray());
            Assert.Contains("Completed and verified (1)", status, StringComparison.Ordinal);
            // Staged file drift is detected by the worker after dispatch. The host cannot confirm its outcome.
            if (failure == "changed staged item")
                Assert.Contains("Failed or unverified: " + Next, status, StringComparison.Ordinal);
            else
                Assert.Contains("Not started (1): " + Next, status, StringComparison.Ordinal);
            if (changedPackage is not null)
                Assert.Contains($"The approved package changed or is incomplete at '{Next}'.", status, StringComparison.Ordinal);
            if (failure == "changed durable plan")
                Assert.Contains("The selected approved import plan has changed.", status, StringComparison.Ordinal);
        }
        else if (failure is not null)
        {
            Assert.Equal(new[] { "capture", "begin", "capture", "preflight", "import", "end" }, calls.ToArray());
            Assert.Contains("Completed and verified (0)", status, StringComparison.Ordinal);
            Assert.Contains("Failed or unverified: " + Screen, status, StringComparison.Ordinal);
            Assert.Contains("Not started (1): " + Next, status, StringComparison.Ordinal);
            if (failure == "unsupported") Assert.Contains("Unsupported binding.", status, StringComparison.Ordinal);
            if (failure == "comparator exception")
            {
                Assert.Contains("Screen comparison failed.", status, StringComparison.Ordinal);
                using var result = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(backup, "direct-result.json")));
                Assert.Equal("Screen comparison failed.", result.RootElement.GetProperty("error").GetString());
                Assert.Equal(Screen, result.RootElement.GetProperty("failed").GetString());
                Assert.Equal(Next, Assert.Single(result.RootElement.GetProperty("notStarted").EnumerateArray()).GetString());
            }
            if (failure == "changed plan during readback")
                Assert.Contains("The selected approved import plan has changed.", status, StringComparison.Ordinal);
            Assert.False(Call(bridge, "host.editor.pickDirectImportTarget", new { sessionId }).Ok);
        }
        else
        {
            Assert.Equal(["Home"], checkedScreens);
            Assert.True(new[] { "capture", "begin", "capture", "preflight", "import", "end" }.SequenceEqual(calls), status);
            Assert.Equal(Original, File.ReadAllText(Path.Combine(backup, "backup", Screen)));
            Assert.Equal(edited, File.ReadAllText(Path.Combine(backup, "approved", Screen)));
            Assert.Contains("Completed and verified (1)", status, StringComparison.Ordinal);
            Assert.True(File.Exists(Path.Combine(backup, "direct-result.json")));
        }
        Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
    }

    private void AssertReadCounts(Activity activity, int items)
    {
        int Count(string name) => activity.Events.Count(e => e.Name == name);
        var reads = Count("deifinu.import.plan.read");
        var parses = Count("deifinu.import.plan.parse");
        var indexes = Count("deifinu.import.plan.index");
        var fresh = Count("deifinu.import.fresh.read");
        log.WriteLine($"items={items} planReads={reads} parses={parses} indexPairs={indexes} freshReads={fresh}");
        Assert.Equal(4 + 3 * items, reads);
        Assert.Equal(1, parses);
        Assert.Equal(1, indexes);
        Assert.Equal(items, fresh);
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
