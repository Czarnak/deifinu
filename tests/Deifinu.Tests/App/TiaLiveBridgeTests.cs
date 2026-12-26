using System.Collections.Concurrent;
using System.Text.Json;
using Deifinu.App;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Worker;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class TiaLiveBridgeTests : IDisposable
{
    private const string Source = "https://app.deifinu.local/index.html";
    private const string DevicePath = "TH-1";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-tia-bridge-");
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private readonly ConcurrentQueue<string> _posted = new();
    private readonly List<HmiExportParams> _exports = [];
    private readonly HashSet<string> _noFiles = new(StringComparer.Ordinal);
    private readonly string _project;
    private readonly Guid _workerAttachment = Guid.NewGuid();

    public TiaLiveBridgeTests()
    {
        _project = Path.Combine(_root.FullName, "Plant", "Plant.ap21_1");
        Directory.CreateDirectory(Path.GetDirectoryName(_project)!);
        _workers.Lister.Result.Portals.Add(
            new PortalInfo
            {
                ProcessId = 42,
                ProjectPath = _project,
                Mode = "WithUserInterface",
            }
        );
        _workers.Handlers[WorkerMethods.SessionAttach] = (request, _) =>
        {
            var parameters = ProtocolJson.ReadParams<SessionAttachParams>(request);
            var result = new SessionAttachResult
            {
                ProcessId = parameters.ProcessId,
                ProjectPath = parameters.ProjectPath,
                WorkerAttachmentId = _workerAttachment,
            };
            result.Devices.Add(
                new LiveHmiDevice
                {
                    DeviceName = "TH-1",
                    SoftwareName = "HMI_RT_1",
                    ScreenCount = 3,
                }
            );
            return result;
        };
        _workers.Handlers[WorkerMethods.SessionDetach] = (request, _) =>
        {
            var parameters = ProtocolJson.ReadParams<SessionDetachParams>(request);
            Assert.Equal(_workerAttachment, parameters.WorkerAttachmentId);
            return new SessionDetachResult
            {
                WorkerAttachmentId = _workerAttachment,
                Confirmed = true,
            };
        };
        _workers.Handlers[WorkerMethods.HmiExport] = (request, context) =>
        {
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            lock (_exports)
            {
                _exports.Add(parameters);
            }

            var result = new HmiExportResult
            {
                DeviceName = "TH-1",
                SoftwareName = "HMI_RT_1",
                DevicePath = DevicePath,
            };
            string[] names = ["Main", "Detail", "Other"];
            var chosen = names
                .Where(name => parameters.AllScreens || parameters.Screens.Contains(name))
                .ToList();
            foreach (var name in names)
            {
                result.AvailableScreens.Add(
                    new LiveScreen { Name = name, Group = name == "Detail" ? "Content" : "" }
                );
            }

            for (var index = 0; index < chosen.Count; index++)
            {
                context.Report(index, chosen.Count, "Screen " + chosen[index]);
                var name = chosen[index];
                if (_noFiles.Contains(name))
                {
                    continue;
                }

                var folder = name == "Detail" ? "Screens/Content" : "Screens";
                var path = $"{folder}/{name}.screen.hmi.yml";
                var items =
                    name == "Main"
                        ? "    Layers:\n      Layer:\n        Items:\n          Window:\n"
                            + "            ObjectType: HmiScreenWindow\n            Screen: Detail\n"
                        : "";
                Write(
                    parameters.WorkFolder,
                    path,
                    $"#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n{items}"
                );
                result.ExportedScreens.Add(
                    new HmiExportedScreen { Name = name, Path = $"{DevicePath}/{path}" }
                );
            }

            result.NotFound.AddRange(parameters.Screens.Where(name => !names.Contains(name)));
            result.Manifest = WorkFolderManifest.Describe(parameters.WorkFolder);
            return result;
        };
    }

    [Fact]
    public void PortalsAreListedFromTheWorker()
    {
        using var bridge = Bridge();

        var response = Send(bridge, HostMethods.TiaListPortals);

        var portal = Assert.Single(Result(response).GetProperty("portals").EnumerateArray());
        Assert.Equal(42, portal.GetProperty("processId").GetInt32());
        Assert.Equal(_project, portal.GetProperty("projectPath").GetString());
    }

    [Fact]
    public void AttachingListsTheDevicesOfTheOpenProject()
    {
        using var bridge = Bridge();

        var response = Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var result = Result(response);
        Assert.Equal(_project, result.GetProperty("projectPath").GetString());
        var device = Assert.Single(result.GetProperty("devices").EnumerateArray());
        Assert.Equal("TH-1", device.GetProperty("deviceName").GetString());
        Assert.False(result.TryGetProperty("workerAttachmentId", out _));
    }

    [Fact]
    public async Task AttachingWithoutDevicesStillRequiresACleanDisconnectBeforeRestart()
    {
        _workers.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            new SessionAttachResult
            {
                ProcessId = 42,
                ProjectPath = _project,
                WorkerAttachmentId = _workerAttachment,
            };
        using var bridge = Bridge();
        Assert.Equal("disconnected", Attachment(bridge));

        var attached = Result(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }));
        Assert.Empty(attached.GetProperty("devices").EnumerateArray());
        Assert.Equal("attached", Attachment(bridge));
        Assert.Equal(
            HostRestartBlocker.TiaAttached,
            (await bridge.TryReserveRestartAsync(default)).Blocker
        );

        var disconnected = Result(Send(bridge, HostMethods.TiaDisconnect));
        Assert.Equal("disconnected", disconnected.GetProperty("attachment").GetString());
        Assert.Equal(2, disconnected.GetProperty("revision").GetInt32());
        var notices = _posted
            .Select(line => JsonSerializer.Deserialize<JsonElement>(line))
            .ToArray();
        Assert.All(notices, notice =>
            Assert.Equal(HostMethods.TiaAttachmentChanged, notice.GetProperty("method").GetString())
        );
        Assert.Equal(
            new[] { "attached", "disconnected" },
            notices.Select(notice =>
                notice.GetProperty("params").GetProperty("attachment").GetString()
            )
        );

        var (reservation, blocker) = await bridge.TryReserveRestartAsync(default);
        Assert.Equal(HostRestartBlocker.None, blocker);
        using (Assert.IsAssignableFrom<IDisposable>(reservation))
        {
            Assert.Equal(
                HostErrorCodes.WorkspaceBusy,
                Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Error?.Code
            );
        }
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
    }

    [Fact]
    public void AnUnattestedWorkerReplyDoesNotEnableLiveOperations()
    {
        _workers.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            new SessionAttachResult { ProcessId = 42, ProjectPath = _project };
        using var bridge = Bridge();

        var response = Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        Assert.Equal(ErrorCodes.SessionLost, response.Error?.Code);
        Assert.Equal("disconnected", Attachment(bridge));
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, HostMethods.TiaListScreens, new { device = "TH-1" }).Error?.Code
        );
        Assert.Equal(1, _workers.Starts);
    }

    [Fact]
    public void DisconnectKeepsTheExportedWorkspaceAndViewerWithoutArchiveAuthority()
    {
        var archivePath = Path.Combine(_root.FullName, "offline.deifinu");
        using var bridge = Bridge(new VciDesktopOptions(() => null, () => null, () => archivePath));
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var workspaceId = Result(
                Send(
                    bridge,
                    HostMethods.TiaRead,
                    new
                    {
                        device = "TH-1",
                        allScreens = false,
                        screens = new[] { "Main" },
                    }
                )
            )
            .GetProperty("workspace")
            .GetProperty("workspaceId")
            .GetGuid();
        var selection = new
        {
            workspaceId,
            selected = new[] { "TH-1/Screens/Main.screen.hmi.yml" },
            excluded = Array.Empty<string>(),
        };
        var sessionId = Result(Send(bridge, HostMethods.BuildVciSession, selection))
            .GetProperty("sessionId")
            .GetGuid();

        var disconnected = Result(Send(bridge, HostMethods.TiaDisconnect));

        Assert.Equal(workspaceId, disconnected.GetProperty("offlineWorkspaceId").GetGuid());
        Assert.True(
            Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = "bundle.json" }).Ok
        );
        Assert.True(Send(bridge, HostMethods.PlanVciSession, selection).Ok);
        var saved = Result(Send(bridge, HostMethods.ExportVciSession, selection))
            .GetProperty("archive");
        Assert.Equal(JsonValueKind.Null, saved.GetProperty("archiveSha256").ValueKind);
        Assert.True(File.Exists(archivePath));
    }

    [Fact]
    public void SessionLossDoesNotReportACleanDisconnectAndAllowsReattachment()
    {
        _workers.Handlers[WorkerMethods.SessionDetach] = (_, _) =>
            throw new WorkerRequestException(ErrorCodes.SessionLost, "Portal closed");
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var lost = Result(Send(bridge, HostMethods.TiaDisconnect));
        Assert.Equal("lost", lost.GetProperty("attachment").GetString());
        Assert.Equal("lost", Attachment(bridge));
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        Assert.Equal("attached", Attachment(bridge));
    }

    [Fact]
    public async Task StatusDetectsAnExitedAttachedWorkerWithoutLaunchingAnotherOne()
    {
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        _workers.Current.Kill();
        await _workers.Current.Exited.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal("lost", Attachment(bridge));
        Assert.Equal(1, _workers.Starts);
        Assert.Equal(
            "lost",
            Result(Send(bridge, HostMethods.TiaDisconnect)).GetProperty("attachment").GetString()
        );
        Assert.Equal(1, _workers.Starts);
    }

    [Fact]
    public async Task RestartClosesAnIdleWorkerWithoutTerminatingIt()
    {
        _workers.Handlers[WorkerMethods.SessionDetach] = (request, _) =>
        {
            var parameters = ProtocolJson.ReadParams<SessionDetachParams>(request);
            Assert.Equal(Guid.Empty, parameters.WorkerAttachmentId);
            return new SessionDetachResult { Confirmed = true };
        };
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaListPortals).Ok);

        var (reservation, blocker) = await bridge.TryReserveRestartAsync(default);

        using var lease = Assert.IsAssignableFrom<IDisposable>(reservation);
        Assert.Equal(HostRestartBlocker.None, blocker);
        Assert.Equal(1, _workers.Starts);
        Assert.Equal(0, _workers.ForcedStops);
    }

    [Fact]
    public void ScreensAndReadsNeedAnAttachFirst()
    {
        using var bridge = Bridge();

        var screens = Send(bridge, HostMethods.TiaListScreens, new { device = "TH-1" });
        var read = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = new[] { "Main" },
                allScreens = false,
            }
        );

        Assert.Equal(ErrorCodes.InvalidRequest, screens.Error?.Code);
        Assert.Equal(ErrorCodes.InvalidRequest, read.Error?.Code);
        Assert.Empty(_exports);
    }

    [Fact]
    public void TheDevicesScreensAreListedWithTheirGroups()
    {
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var response = Send(bridge, HostMethods.TiaListScreens, new { device = "TH-1" });

        var screens = Result(response).GetProperty("screens").EnumerateArray().ToList();
        Assert.Equal(
            ["Main", "Detail", "Other"],
            screens.Select(screen => screen.GetProperty("name").GetString())
        );
        Assert.Equal("Content", screens[1].GetProperty("group").GetString());
        Assert.Equal(_project, Assert.Single(_exports).ProjectPath);
    }

    [Fact]
    public void AReadOpensTheExportAsTheWorkspaceWithTheChosenScreensSelected()
    {
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var response = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = new[] { "Main" },
                allScreens = false,
            }
        );

        var result = Result(response);
        var workspace = result.GetProperty("workspace");
        Assert.Equal(
            ["TH-1/Screens/Content/Detail.screen.hmi.yml", "TH-1/Screens/Main.screen.hmi.yml"],
            workspace
                .GetProperty("screens")
                .EnumerateArray()
                .Select(screen => screen.GetProperty("path").GetString())
                .Order(StringComparer.Ordinal)
        );
        Assert.Equal(
            ["TH-1/Screens/Main.screen.hmi.yml"],
            result.GetProperty("selected").EnumerateArray().Select(path => path.GetString())
        );
        var plan = Send(
            bridge,
            HostMethods.PlanVciSession,
            new
            {
                workspaceId = workspace.GetProperty("workspaceId").GetString(),
                selected = new[] { "TH-1/Screens/Main.screen.hmi.yml" },
                excluded = Array.Empty<string>(),
            }
        );
        Assert.True(plan.Ok, plan.Error?.Message);
    }

    [Fact]
    public void AReadReportsEachStepToTheUiBeforeItsAnswer()
    {
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var request = RpcRequest.Create(
            "read-1",
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = Array.Empty<string>(),
                allScreens = true,
            }
        );
        var response = ProtocolJson.ParseResponse(
            bridge.Handle(Source, ProtocolJson.SerializeLine(request))!
        );

        Assert.True(response.Ok, response.Error?.Message);
        var steps = PostedProgress().ToList();
        Assert.All(steps, line => Assert.Equal("read-1", line.Id));
        Assert.Equal(
            ["Screen Main", "Screen Detail", "Screen Other"],
            steps.Select(line => line.Progress!.Message)
        );
        Assert.Equal(3, Result(response).GetProperty("selected").GetArrayLength());
    }

    [Fact]
    public void LiveReadNeverAssumesTheProjectFolderEvenWhenItHoldsCompiledFiles()
    {
        Directory.CreateDirectory(Path.Combine(Path.GetDirectoryName(_project)!, "IM", "HMI", "I"));
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var response = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = new[] { "Other" },
                allScreens = false,
            }
        );

        var result = Result(response);
        var workspace = result.GetProperty("workspace");
        Assert.Equal(
            "TH-1",
            workspace.GetProperty("liveTarget").GetProperty("deviceName").GetString()
        );
        Assert.Contains(workspace.GetProperty("diagnostics").EnumerateArray(), diagnostic =>
            diagnostic.GetProperty("code").GetString() == "live-compiled-device-unconfirmed"
        );
        var noSaved = Send(
            bridge,
            HostMethods.BuildVciSession,
            new
            {
                workspaceId = workspace.GetProperty("workspaceId").GetGuid(),
                selected = new[] { "Other" },
                excluded = Array.Empty<string>(),
                includeCompiledGraphics = true,
            }
        );
        Assert.False(noSaved.Ok);
        Assert.Equal(ErrorCodes.InvalidRequest, noSaved.Error?.Code);
        Assert.Equal(DesktopText.Get("ChooseCompiledProjectFirst"), noSaved.Error?.Message);
    }

    [Fact]
    public void AScreenTheDeviceDoesNotHaveIsReported()
    {
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var response = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = new[] { "Missing" },
                allScreens = false,
            }
        );

        Assert.Equal(ErrorCodes.TargetNotFound, response.Error?.Code);
        Assert.Contains("Missing", response.Error?.Message);
    }

    [Fact]
    public void AWholeDeviceReadSelectsOnlyConfirmedScreensAndReportsMissingRoots()
    {
        _noFiles.Add("Detail");
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var result = Result(
            Send(bridge, HostMethods.TiaRead, new { device = "TH-1", allScreens = true })
        );

        Assert.Equal(
            ["Main", "Other"],
            result.GetProperty("confirmedRoots").EnumerateArray().Select(root => root.GetString())
        );
        Assert.Equal(
            "Detail",
            Assert.Single(result.GetProperty("missingRoots").EnumerateArray()).GetString()
        );
        Assert.Equal(2, result.GetProperty("selected").GetArrayLength());
        Assert.Contains(result.GetProperty("warnings").EnumerateArray(), entry =>
            entry.GetString()!.Contains("Detail")
        );
    }

    [Fact]
    public void AReadReportsMissingDependenciesWithoutDroppingTheRoot()
    {
        _noFiles.Add("Detail");
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var result = Result(
            Send(
                bridge,
                HostMethods.TiaRead,
                new
                {
                    device = "TH-1",
                    allScreens = false,
                    screens = new[] { "Main" },
                }
            )
        );

        Assert.Empty(result.GetProperty("missingRoots").EnumerateArray());
        Assert.Equal(
            "Detail",
            Assert.Single(result.GetProperty("missingDependencies").EnumerateArray()).GetString()
        );
        Assert.Equal(
            "TH-1/Screens/Main.screen.hmi.yml",
            Assert.Single(result.GetProperty("selected").EnumerateArray()).GetString()
        );
    }

    [Fact]
    public void AnUnconfirmedRootLeavesThePreviousWorkspaceUsable()
    {
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });
        var previous = Result(
            Send(
                bridge,
                HostMethods.TiaRead,
                new
                {
                    device = "TH-1",
                    allScreens = false,
                    screens = new[] { "Main" },
                }
            )
        );
        var workspaceId = previous.GetProperty("workspace").GetProperty("workspaceId").GetString();
        _noFiles.Add("Other");

        var rejected = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                allScreens = false,
                screens = new[] { "Main", "Other" },
            }
        );

        Assert.Equal(ErrorCodes.TargetNotFound, rejected.Error?.Code);
        Assert.Contains("did not produce confirmed VCI files for: Other", rejected.Error?.Message);
        var plan = Send(
            bridge,
            HostMethods.PlanVciSession,
            new
            {
                workspaceId,
                selected = new[] { "TH-1/Screens/Main.screen.hmi.yml" },
                excluded = Array.Empty<string>(),
            }
        );
        Assert.True(plan.Ok, plan.Error?.Message);
    }

    [Fact]
    public void AReadWithoutScreensIsRefused()
    {
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var response = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = Array.Empty<string>(),
                allScreens = false,
            }
        );

        Assert.Equal(ErrorCodes.InvalidRequest, response.Error?.Code);
    }

    [Fact]
    public void WorkerErrorsKeepTheirCode()
    {
        using var bridge = Bridge();

        var response = Send(bridge, HostMethods.TiaAttach, new { processId = 7 });

        Assert.Equal(ErrorCodes.TargetNotFound, response.Error?.Code);
        Assert.Contains("process ID 7", response.Error?.Message);
    }

    [Fact]
    public async Task ARunningReadCanBeCancelled()
    {
        using var started = new ManualResetEventSlim();
        _workers.Handlers[WorkerMethods.HmiExport] = (_, context) =>
        {
            started.Set();
            context.Cancellation.WaitHandle.WaitOne(TimeSpan.FromSeconds(30));
            context.Cancellation.ThrowIfCancellationRequested();
            throw new InvalidOperationException("The read was not cancelled.");
        };
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var read = Task.Run(() =>
            Send(
                bridge,
                HostMethods.TiaRead,
                new
                {
                    device = "TH-1",
                    screens = new[] { "Main" },
                    allScreens = false,
                }
            )
        );
        Assert.True(started.Wait(TimeSpan.FromSeconds(10)));
        var cancel = Send(bridge, HostMethods.TiaCancelRead, new { requestId = "tia" });

        Assert.True(Result(cancel).GetProperty("cancelled").GetBoolean());
        Assert.Equal(ErrorCodes.Cancelled, (await read).Error?.Code);
        Assert.False(
            Result(Send(bridge, HostMethods.TiaCancelRead, new { requestId = "tia" }))
                .GetProperty("cancelled")
                .GetBoolean()
        );
    }

    [Fact]
    public void ACompileNeedsAnAttachAndADeviceAndASaveChoice()
    {
        using var bridge = Bridge();
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, HostMethods.TiaCompile, new { device = "TH-1", save = false }).Error?.Code
        );
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, HostMethods.TiaCompile, new { device = "TH-1" }).Error?.Code
        );
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, HostMethods.TiaCompile, new { save = true }).Error?.Code
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void ACompileUsesTheAttachedProjectAndPostsItsSteps(bool save)
    {
        HmiCompileParams? sent = null;
        _workers.Handlers[WorkerMethods.HmiCompile] = (request, context) =>
        {
            sent = ProtocolJson.ReadParams<HmiCompileParams>(request);
            context.Report(0, 2, "Compiling HMI_RT_1");
            context.Report(1, 2, "Saving the project");
            return new HmiCompileResult
            {
                DeviceName = "TH-1",
                SoftwareName = "HMI_RT_1",
                State = "Success",
                Saved = sent.Save,
            };
        };
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var result = Result(Send(bridge, HostMethods.TiaCompile, new { device = "TH-1", save }));

        Assert.Equal(42, sent!.ProcessId);
        Assert.Equal(_project, sent.ProjectPath);
        Assert.Equal("TH-1", sent.Device);
        Assert.True(sent.AllowProjectChanges);
        Assert.Equal(save, sent.Save);
        Assert.Equal("Success", result.GetProperty("state").GetString());
        Assert.Equal(save, result.GetProperty("saved").GetBoolean());
        Assert.Equal(
            ["Compiling HMI_RT_1", "Saving the project"],
            PostedProgress().Select(line => line.Progress!.Message)
        );
    }

    [Fact]
    public void CompilerErrorsComeBackAsTheResult()
    {
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
            new HmiCompileResult
            {
                State = "Error",
                ErrorCount = 1,
                NotSavedReason = "The compile reported errors, so the project was not saved.",
                Messages =
                {
                    new HmiCompileMessage
                    {
                        Path = "HMI_RT_1/Screens/Main",
                        Description = "Broken",
                        State = "Error",
                    },
                },
            };
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var result = Result(
            Send(bridge, HostMethods.TiaCompile, new { device = "TH-1", save = true })
        );

        Assert.Equal("Error", result.GetProperty("state").GetString());
        Assert.False(result.GetProperty("saved").GetBoolean());
        Assert.Contains("not saved", result.GetProperty("notSavedReason").GetString());
        Assert.Equal(1, result.GetProperty("messages").GetArrayLength());
    }

    [Theory]
    [InlineData(ErrorCodes.ProjectModified)]
    [InlineData(ErrorCodes.SessionLost)]
    public void ARefusedOrLostCompileKeepsTheWorkersCode(string code)
    {
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
            throw new WorkerRequestException(code, "refused");
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var response = Send(bridge, HostMethods.TiaCompile, new { device = "TH-1", save = true });

        Assert.Equal(code, response.Error?.Code);
    }

    [Fact]
    public void CloseBeforeDispatchPreventsCompileAndSave()
    {
        var compiles = 0;
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
        {
            Interlocked.Increment(ref compiles);
            return new HmiCompileResult { State = "Success", Saved = true };
        };
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var received = CompileRequest();
        Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
        var response = ProtocolJson.ParseResponse(bridge.Handle(Source, received)!);
        Assert.Equal(ErrorCodes.Cancelled, response.Error?.Code);
        Assert.Equal(0, compiles);
        bridge.Dispose();
        Assert.True(_workers.Current.HasExited);
        Assert.Empty(_exports);
    }

    [Fact]
    public async Task CompileAndSavePreventsCloseThroughVisibleDelivery()
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var compiles = 0;
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
        {
            Interlocked.Increment(ref compiles);
            started.SetResult();
            if (!release.Wait(TimeSpan.FromSeconds(15))) throw new TimeoutException();
            return new HmiCompileResult { State = "Success", Saved = true };
        };
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var received = CompileRequest();
        var posted = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var dispatch = bridge.HandleWebMessageAsync(Source, received, response =>
        {
            Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryReserveClose(bridge.EditorChanges));
            posted.SetResult(response);
            return true;
        }, Assert.Fail);
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryReserveClose(bridge.EditorChanges));
            Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryNavigate(1));
            Assert.Equal(HostRestartBlocker.TiaOperation, (await bridge.TryReserveRestartAsync(default)).Blocker);
            Assert.False(_workers.Current.HasExited);
        }
        finally
        {
            release.Set();
        }
        var reply = await posted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(Result(ProtocolJson.ParseResponse(reply)).GetProperty("saved").GetBoolean());
        Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryReserveClose(bridge.EditorChanges));
        Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryNavigate(2));
        Assert.Equal(HostRestartBlocker.TiaOperation, (await bridge.TryReserveRestartAsync(default)).Blocker);
        Assert.False(_workers.Current.HasExited);
        Assert.False(Result(Send(bridge, HostBridge.ResultDisplayedMethod, new { requestId = "old" }))
            .GetProperty("confirmed").GetBoolean());
        Assert.False(dispatch.IsCompleted);
        Assert.True(Result(Send(bridge, HostBridge.ResultDisplayedMethod, new { requestId = "save" }))
            .GetProperty("confirmed").GetBoolean());
        await dispatch.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(1, compiles);
        Assert.Empty(_exports);
        Assert.Equal(HostRestartBlocker.None, bridge.TryNavigate(3));
        Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
        bridge.Dispose();
        Assert.True(_workers.Current.HasExited);
    }

    private static string CompileRequest() => ProtocolJson.SerializeLine(
        RpcRequest.Create("save", HostMethods.TiaCompile, new { device = "TH-1", save = true })
    );

    [Theory]
    [InlineData(false, true)]
    [InlineData(true, true)]
    [InlineData(true, false)]
    public async Task UndeliveredCompileReportsTheKnownOutcomeBeforeReleasingClose(bool posted, bool saved)
    {
        var compiles = 0;
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
        {
            Interlocked.Increment(ref compiles);
            return new HmiCompileResult { State = "Success", Saved = saved };
        };
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var reports = new List<string>();
        await bridge.HandleWebMessageAsync(Source, CompileRequest(), reply =>
        {
            Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryReserveClose(bridge.EditorChanges));
            Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryNavigate(1));
            Assert.Equal(saved, Result(ProtocolJson.ParseResponse(reply)).GetProperty("saved").GetBoolean());
            return posted;
        }, message =>
        {
            Assert.False(_workers.Current.HasExited);
            Assert.Equal(HostRestartBlocker.TiaOperation, bridge.TryReserveClose(bridge.EditorChanges));
            reports.Add(message);
        }, TimeSpan.Zero);
        Assert.Contains(saved ? "confirmed the save" : "No save is confirmed", Assert.Single(reports));
        Assert.Equal(1, compiles);
        Assert.Empty(_exports);
        Assert.False(Result(Send(bridge, HostBridge.ResultDisplayedMethod, new { requestId = "save" }))
            .GetProperty("confirmed").GetBoolean());
        Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
    }

    [Fact]
    public async Task UndeliveredReadOffersRecoveryWithoutASecondSave()
    {
        using var bridge = Bridge();
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var read = ProtocolJson.SerializeLine(RpcRequest.Create("refresh", HostMethods.TiaRead,
            new { device = "TH-1", screens = new[] { "Main" }, allScreens = false }));
        var reports = new List<string>();
        await bridge.HandleWebMessageAsync(Source, read, response =>
        {
            Assert.True(ProtocolJson.ParseResponse(response).Ok);
            return false;
        }, reports.Add);
        Assert.Contains("read the screens again", Assert.Single(reports));
        Assert.Equal(HostRestartBlocker.None, bridge.TryReserveClose(bridge.EditorChanges));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CloseOrNavigationCanWinBetweenReceiptAndDispatch(bool close)
    {
        using var bridge = Bridge();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var posted = new List<string>();
        var queued = bridge.HandleWebMessageAsync(Source, CompileRequest(), Record, Assert.Fail,
            dispatchAsync: async dispatch =>
            {
                await release.Task;
                return dispatch();
            });
        Assert.False(queued.IsCompleted);
        var blocker = close ? bridge.TryReserveClose(bridge.EditorChanges) : bridge.TryNavigate(1);
        release.SetResult();
        await queued.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(HostRestartBlocker.None, blocker);
        Assert.Empty(posted);
        if (!close)
        {
            bridge.NavigationCompleted(2);
            await bridge.HandleWebMessageAsync(Source, CompileRequest(), Record, Assert.Fail);
            Assert.Equal(ErrorCodes.Cancelled, ProtocolJson.ParseResponse(Assert.Single(posted)).Error?.Code);
            posted.Clear();
            bridge.NavigationCompleted(1);
            var info = ProtocolJson.SerializeLine(RpcRequest.Create("info", HostMethods.Info));
            await bridge.HandleWebMessageAsync(Source, info, Record, Assert.Fail);
            Assert.True(ProtocolJson.ParseResponse(Assert.Single(posted)).Ok);
        }
        Assert.Equal(0, _workers.Starts);
        Assert.Empty(_exports);

        bool Record(string reply)
        {
            posted.Add(reply);
            return true;
        }
    }

    [Fact]
    public async Task RestartBeforeCompileDispatchRejectsItWithoutStartingAWorker()
    {
        using var bridge = Bridge();
        var captured = CompileRequest();
        var (reservation, blocker) = await bridge.TryReserveRestartAsync(default);
        using (reservation)
        {
            Assert.Equal(HostRestartBlocker.None, blocker);
            var replies = new List<string>();
            await bridge.HandleWebMessageAsync(Source, captured, reply =>
            {
                replies.Add(reply);
                return true;
            }, Assert.Fail);
            Assert.Equal(HostErrorCodes.WorkspaceBusy,
                ProtocolJson.ParseResponse(Assert.Single(replies)).Error?.Code);
            var undelivered = new List<string>();
            await bridge.HandleWebMessageAsync(Source, captured, _ => false, undelivered.Add);
            Assert.Contains("No save is confirmed", Assert.Single(undelivered));
            Assert.Equal(0, _workers.Starts);
            Assert.Empty(_exports);
        }
    }

    [Fact]
    public async Task ARunningCompileBlocksReadsAndCannotBeCancelled()
    {
        using var started = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
        {
            started.Set();
            release.Wait(TimeSpan.FromSeconds(30));
            return new HmiCompileResult { State = "Success" };
        };
        using var bridge = Bridge();
        Send(bridge, HostMethods.TiaAttach, new { processId = 42 });

        var compile = Task.Run(() =>
            Send(bridge, HostMethods.TiaCompile, new { device = "TH-1", save = false })
        );
        Assert.True(started.Wait(TimeSpan.FromSeconds(10)));
        var read = Send(
            bridge,
            HostMethods.TiaRead,
            new
            {
                device = "TH-1",
                screens = new[] { "Main" },
                allScreens = false,
            }
        );
        var cancel = Send(bridge, HostMethods.TiaCancelRead, new { requestId = "tia" });
        Assert.Equal(
            HostRestartBlocker.TiaOperation,
            (await bridge.TryReserveRestartAsync(default)).Blocker
        );
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, HostMethods.TiaDisconnect).Error?.Code
        );
        release.Set();

        Assert.Equal(ErrorCodes.InvalidRequest, read.Error?.Code);
        Assert.Contains("compile", read.Error?.Message);
        Assert.False(Result(cancel).GetProperty("cancelled").GetBoolean());
        Assert.True((await compile).Ok);
        Assert.Empty(_exports);
    }

    [Fact]
    public void TiaMethodsAreUnknownWithoutAWorker()
    {
        using var bridge = new HostBridge("1.2.3", () => new DoctorResult(), () => null);

        Assert.Equal(
            ErrorCodes.UnknownMethod,
            Send(bridge, HostMethods.TiaListPortals).Error?.Code
        );
    }

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }

    private HostBridge Bridge(VciDesktopOptions? options = null) =>
        new(
            "1.2.3",
            () => new DoctorResult(),
            () => null,
            options,
            workers: _workers,
            post: _posted.Enqueue
        );

    private static string? Attachment(HostBridge bridge) =>
        Result(Send(bridge, HostMethods.TiaStatus)).GetProperty("attachment").GetString();

    private IEnumerable<WorkerLine> PostedProgress() =>
        _posted
            .Where(line =>
                JsonSerializer.Deserialize<JsonElement>(line).TryGetProperty("progress", out _)
            )
            .Select(ProtocolJson.ParseWorkerLine);

    private static RpcResponse Send(HostBridge bridge, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(
            bridge.Handle(
                Source,
                ProtocolJson.SerializeLine(RpcRequest.Create("tia", method, parameters))
            )!
        );

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    private static void Write(string workFolder, string relative, string text)
    {
        var path = Path.Combine(workFolder, DevicePath, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
    }
}
