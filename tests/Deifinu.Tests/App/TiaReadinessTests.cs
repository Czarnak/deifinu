using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Diagnostics;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Worker;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class TiaReadinessTests
{
    private const string Source = "https://app.deifinu.local/index.html";
    private const string CheckMethod = "host.readiness.checkTia";
    private const string CancelMethod = "host.readiness.cancelTia";
    private const string ProjectPath = @"C:\Fixtures\Synthetic.ap21_1";
    private static readonly TimeSpan TestDeadline = TimeSpan.FromSeconds(8);

    [Fact]
    public void PassiveAndStaticRequestsDoNotStartAWorker()
    {
        using var workers = new ScriptedWorkerFactory();
        var copies = 0;
        using var bridge = Bridge(workers, () => copies++);

        Assert.True(Send(bridge, HostMethods.Info).Ok);
        Assert.True(Send(bridge, HostMethods.TiaStatus).Ok);
        Assert.True(Send(bridge, HostMethods.Doctor).Ok);
        Assert.True(Send(bridge, "diagnostics.options").Ok);
        Assert.True(Send(bridge, HostMethods.Doctor).Ok);
        Assert.True(Send(bridge, "diagnostics.copy").Ok);
        Assert.True(Send(bridge, HostMethods.PickVciWorkspace).Ok);
        Assert.True(Send(bridge, "host.doctor.rdf2xml").Ok);
        Assert.False(
            Result(Send(bridge, CancelMethod, new { requestId = NewRequestId() }))
                .GetProperty("cancelled")
                .GetBoolean()
        );
        var foreignRequest = ProtocolJson.SerializeLine(
            RpcRequest.Create(NewRequestId(), CheckMethod)
        );
        Assert.Null(bridge.Handle("https://example.com/", foreignRequest));

        Assert.Equal(1, copies);
        Assert.Equal(0, workers.Starts);
    }

    [Fact]
    public void CancellationDispatchedBeforeTheMatchingCheckPreventsItsWorkerFromStarting()
    {
        using var workers = new ScriptedWorkerFactory();
        using var bridge = Bridge(workers);
        var requestId = NewRequestId();

        var cancellation = Result(Send(bridge, CancelMethod, new { requestId }));

        Assert.False(cancellation.GetProperty("cancelled").GetBoolean());
        AssertProbe(Result(Send(bridge, CheckMethod, id: requestId)), "cancelled", "notChecked");
        Assert.Equal(0, workers.Starts);
        Assert.True(Send(bridge, CheckMethod).Ok);
        Assert.Equal(1, workers.Starts);
    }

    [Fact]
    public async Task DiscoveryCannotStartAnUnverifiedReplacementAfterPing()
    {
        var factory = new ExitsAfterPingFactory();

        var result = await TiaReadinessProbe.RunAsync(factory, CancellationToken.None);

        Assert.Equal("ready", result.Worker);
        Assert.Equal("error", result.Openness);
        Assert.Equal(1, factory.Starts);
    }

    private sealed class ExitsAfterPingFactory : IWorkerConnectionFactory
    {
        public int Starts { get; private set; }

        public IWorkerConnection Start()
        {
            Starts++;
            return new ExitsAfterPingConnection();
        }
    }

    private sealed class ExitsAfterPingConnection : IWorkerConnection
    {
        private readonly StringWriter _input = new();
        public TextWriter Input => _input;
        public TextReader Output { get; } =
            new StringReader(ProtocolJson.SerializeLine(RpcResponse.Success("1", ReadyWorker())));
        public bool HasExited => _input.GetStringBuilder().Length > 0;
        public int? ProcessId => null;
        public string RecentDiagnostics => string.Empty;

        public void Kill() { }

        public void Dispose()
        {
            Output.Dispose();
            _input.Dispose();
        }
    }

    [Fact]
    public async Task RepeatedExplicitProbesUseSeparateWorkersAndOnlyPingAndList()
    {
        using var workers = new ScriptedWorkerFactory();
        var calls = new ConcurrentQueue<string>();
        workers.Handlers[WorkerMethods.Ping] = (request, _) =>
        {
            calls.Enqueue(request.Method);
            return ReadyWorker();
        };
        workers.Handlers[WorkerMethods.ListPortals] = (request, _) =>
        {
            calls.Enqueue(request.Method);
            return Portals(Portal(42, ProjectPath));
        };
        foreach (
            var method in new[]
            {
                WorkerMethods.SessionAttach,
                WorkerMethods.SessionDetach,
                WorkerMethods.HmiCompile,
                WorkerMethods.HmiExport,
                WorkerMethods.HmiProbeDefaults,
            }
        )
        {
            workers.Handlers[method] = (request, _) =>
            {
                calls.Enqueue(request.Method);
                throw new InvalidOperationException("Readiness can only ping and list.");
            };
        }
        using var bridge = Bridge(workers);

        var first = Result(Send(bridge, CheckMethod));
        var firstWorker = workers.Current;
        await firstWorker.Exited.WaitAsync(TestDeadline);
        var second = Result(Send(bridge, CheckMethod));
        await workers.Current.Exited.WaitAsync(TestDeadline);

        AssertProbe(first, "ready", "eligible", eligibleProjects: 1);
        AssertProbe(second, "ready", "eligible", eligibleProjects: 1);
        Assert.DoesNotContain(
            "projectPath",
            first.GetRawText(),
            StringComparison.OrdinalIgnoreCase
        );
        Assert.Equal(2, workers.Starts);
        Assert.NotSame(firstWorker, workers.Current);
        Assert.Equal(
            [
                WorkerMethods.Ping,
                WorkerMethods.ListPortals,
                WorkerMethods.Ping,
                WorkerMethods.ListPortals,
            ],
            calls.ToArray()
        );
    }

    [Theory]
    [InlineData("noInstances", 0, false, 0)]
    [InlineData("noOpenProject", 1, false, 0)]
    [InlineData("noOpenProject", 1, false, 1)]
    [InlineData("headless", 0, true, 1)]
    [InlineData("eligible", 2, true, 1)]
    public void DiscoveryDistinguishesOpenUiProjectsAndHeadlessInstances(
        string expected,
        int uiInstances,
        bool projectIsOpen,
        int headlessInstances
    )
    {
        using var workers = new ScriptedWorkerFactory();
        workers.Handlers[WorkerMethods.Ping] = (_, _) => ReadyWorker();
        for (var index = 0; index < uiInstances; index++)
        {
            workers.Lister.Result.Portals.Add(
                Portal(42 + index, projectIsOpen ? ProjectPath : null)
            );
        }
        if (headlessInstances > 0)
        {
            workers.Lister.Result.Portals.Add(Portal(84, ProjectPath, headless: true));
        }
        using var bridge = Bridge(workers);

        AssertProbe(
            Result(Send(bridge, CheckMethod)),
            "ready",
            expected,
            projectIsOpen ? uiInstances : 0,
            headlessInstances
        );
    }

    [Theory]
    [InlineData("unsupported", true)]
    [InlineData(ProtocolInfo.Version, false)]
    public void IncompatibleWorkerStopsBeforeOpennessDiscovery(string protocolVersion, bool is64Bit)
    {
        using var workers = new ScriptedWorkerFactory();
        var listed = false;
        workers.Handlers[WorkerMethods.Ping] = (_, _) =>
        {
            var ping = ReadyWorker();
            ping.ProtocolVersion = protocolVersion;
            ping.Is64Bit = is64Bit;
            return ping;
        };
        workers.Handlers[WorkerMethods.ListPortals] = (_, _) =>
        {
            listed = true;
            return Portals();
        };
        using var bridge = Bridge(workers);

        AssertProbe(Result(Send(bridge, CheckMethod)), "incompatible", "notChecked");
        Assert.False(listed);
    }

    [Fact]
    public void OpennessFailureLeavesWorkerReadyAndCanBeRetried()
    {
        using var workers = new ScriptedWorkerFactory();
        var calls = 0;
        workers.Handlers[WorkerMethods.Ping] = (_, _) => ReadyWorker();
        workers.Handlers[WorkerMethods.ListPortals] = (_, _) =>
            Interlocked.Increment(ref calls) == 1
                ? throw new OpennessUnavailableException("fixture loader diagnostic")
                : Portals();
        using var bridge = Bridge(workers);

        var first = Result(Send(bridge, CheckMethod));
        AssertProbe(first, "ready", "unavailable");
        Assert.DoesNotContain("fixture loader diagnostic", first.GetRawText());
        AssertProbe(Result(Send(bridge, CheckMethod)), "ready", "noInstances");
        Assert.Equal(2, workers.Starts);
    }

    [Theory]
    [InlineData(false, "timeout", "notChecked")]
    [InlineData(true, "ready", "timeout")]
    public async Task ATimeoutPreservesTheOutcomeOfEarlierPhases(
        bool timeOutDiscovery,
        string expectedWorker,
        string expectedOpenness
    )
    {
        using var workers = new ScriptedWorkerFactory();
        workers.Handlers[WorkerMethods.Ping] = (_, _) => ReadyWorker();
        workers.Handlers[timeOutDiscovery ? WorkerMethods.ListPortals : WorkerMethods.Ping] = (
            _,
            context
        ) =>
        {
            context.Cancellation.WaitHandle.WaitOne(TestDeadline);
            context.Cancellation.ThrowIfCancellationRequested();
            throw new InvalidOperationException(
                "The timeout test never received worker cancellation."
            );
        };
        var options = new WorkerClientOptions
        {
            RequestTimeout = TimeSpan.FromSeconds(1),
            CancelGrace = TimeSpan.FromSeconds(1),
        };

        var probe = await TiaReadinessProbe.RunAsync(workers, CancellationToken.None, options);
        var result = Result(
            ProtocolJson.ParseResponse(
                ProtocolJson.SerializeLine(RpcResponse.Success("timeout", probe))
            )
        );

        AssertProbe(result, expectedWorker, expectedOpenness);
        await workers.Current.Exited.WaitAsync(TestDeadline);
    }

    [Fact]
    public async Task OnlyTheMatchingRequestCanCancelAnActiveProbeBeforeRetry()
    {
        using var workers = new ScriptedWorkerFactory();
        using var release = new ManualResetEvent(initialState: false);
        var enteredDiscovery = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var listed = 0;
        workers.Handlers[WorkerMethods.Ping] = (_, _) => ReadyWorker();
        workers.Handlers[WorkerMethods.ListPortals] = (_, context) =>
        {
            if (Interlocked.Increment(ref listed) == 1)
            {
                enteredDiscovery.TrySetResult();
                WaitHandle.WaitAny([context.Cancellation.WaitHandle, release], TestDeadline);
                context.Cancellation.ThrowIfCancellationRequested();
            }
            return Portals();
        };
        using var bridge = Bridge(workers);
        var requestId = NewRequestId();
        var pending = Task.Run(() => Send(bridge, CheckMethod, id: requestId));

        try
        {
            await enteredDiscovery.Task.WaitAsync(TestDeadline);
            Assert.False(
                Result(Send(bridge, CancelMethod, new { requestId = NewRequestId() }))
                    .GetProperty("cancelled")
                    .GetBoolean()
            );
            Assert.Equal(HostErrorCodes.WorkspaceBusy, Send(bridge, CheckMethod).Error?.Code);
            Assert.Equal(
                HostErrorCodes.WorkspaceBusy,
                Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Error?.Code
            );
            Assert.Equal(
                HostRestartBlocker.TiaOperation,
                (await bridge.TryReserveRestartAsync(default)).Blocker
            );
            Assert.Equal(1, workers.Starts);
            Assert.True(
                Result(Send(bridge, CancelMethod, new { requestId }))
                    .GetProperty("cancelled")
                    .GetBoolean()
            );

            AssertProbe(Result(await pending.WaitAsync(TestDeadline)), "ready", "cancelled");
        }
        finally
        {
            release.Set();
            await pending.WaitAsync(TestDeadline);
        }

        Assert.False(
            Result(Send(bridge, CancelMethod, new { requestId }))
                .GetProperty("cancelled")
                .GetBoolean()
        );
        AssertProbe(Result(Send(bridge, CheckMethod)), "ready", "noInstances");
        Assert.Equal(2, workers.Starts);
    }

    [Fact]
    public void AnAttachedLiveSessionBlocksTheProbeWithoutChangingTheAttachment()
    {
        using var workers = new ScriptedWorkerFactory();
        var workerAttachment = Guid.NewGuid();
        workers.Lister.Result.Portals.Add(Portal(42, ProjectPath));
        workers.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            new SessionAttachResult
            {
                ProcessId = 42,
                ProjectPath = ProjectPath,
                WorkerAttachmentId = workerAttachment,
            };
        using var bridge = Bridge(workers);
        Assert.True(Send(bridge, HostMethods.TiaAttach, new { processId = 42 }).Ok);
        var attachedWorker = workers.Current;

        Assert.Equal(HostErrorCodes.WorkspaceBusy, Send(bridge, CheckMethod).Error?.Code);

        Assert.Equal(1, workers.Starts);
        Assert.Same(attachedWorker, workers.Current);
        Assert.False(attachedWorker.HasExited);
        Assert.Equal(
            "attached",
            Result(Send(bridge, HostMethods.TiaStatus)).GetProperty("attachment").GetString()
        );
    }

    private static HostBridge Bridge(IWorkerConnectionFactory workers, Action? copied = null) =>
        new(
            "1.2.3",
            () => new DoctorResult(),
            () => null,
            workers: workers,
            diagnostics: new DiagnosticsBridge(
                _ =>
                    DiagnosticReport.Create(
                        ApplicationMode.Portable,
                        new DiagnosticVersions("1.2.3", "0.1.1"),
                        new Version(10, 0, 26100),
                        Architecture.X64,
                        new DoctorResult(),
                        null
                    ),
                _ =>
                {
                    copied?.Invoke();
                    return true;
                },
                _ => false,
                _ => false
            ),
            checkRdf2Xml: () => new DoctorCheck { Id = "rdf2xml" }
        );

    private static PingResult ReadyWorker() =>
        new()
        {
            ProtocolVersion = ProtocolInfo.Version,
            Is64Bit = true,
            WorkerVersion = "0.1.1",
            Framework = ".NET Framework 4.8",
        };

    private static ListPortalsResult Portals(params PortalInfo[] portals) =>
        new() { Portals = [.. portals] };

    private static PortalInfo Portal(int processId, string? projectPath, bool headless = false) =>
        new()
        {
            ProcessId = processId,
            ProjectPath = projectPath,
            Mode = headless ? "WithoutUserInterface" : "WithUserInterface",
        };

    private static string NewRequestId() => Guid.NewGuid().ToString("D");

    private static RpcResponse Send(
        HostBridge bridge,
        string method,
        object? parameters = null,
        string? id = null
    ) =>
        ProtocolJson.ParseResponse(
            bridge.Handle(
                Source,
                ProtocolJson.SerializeLine(
                    RpcRequest.Create(id ?? NewRequestId(), method, parameters)
                )
            )!
        );

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    private static void AssertProbe(
        JsonElement result,
        string worker,
        string openness,
        int eligibleProjects = 0,
        int headlessInstances = 0
    )
    {
        Assert.Equal(worker, result.GetProperty("worker").GetString());
        Assert.Equal(openness, result.GetProperty("openness").GetString());
        Assert.Equal(eligibleProjects, result.GetProperty("eligibleProjects").GetInt32());
        Assert.Equal(headlessInstances, result.GetProperty("headlessInstances").GetInt32());
    }
}
