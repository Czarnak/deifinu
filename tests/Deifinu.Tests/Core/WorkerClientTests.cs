using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class WorkerClientTests
{
    private static readonly TimeSpan ShortTimeout = TimeSpan.FromMilliseconds(300);

    [Fact]
    public async Task PingRoundTripsThroughTheRealDispatcher()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var client = new WorkerClient(factory);

        var ping = await client.PingAsync();

        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.Equal(1, factory.Starts);
    }

    [Fact]
    public async Task ConsecutiveRequestsReuseOneWorker()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var client = new WorkerClient(factory);

        await client.PingAsync();
        await client.PingAsync();
        await client.ListPortalsAsync();

        Assert.Equal(1, factory.Starts);
    }

    [Fact]
    public async Task ListPortalsReturnsPortals()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        factory.Lister.Result = new ListPortalsResult
        {
            Portals =
            {
                new PortalInfo
                {
                    ProcessId = 7,
                    ProjectPath = null,
                    Mode = "WithUserInterface",
                },
            },
        };
        using var client = new WorkerClient(factory);

        var result = await client.ListPortalsAsync();

        Assert.Single(result.Portals);
        Assert.Equal(7, result.Portals[0].ProcessId);
    }

    [Fact]
    public async Task RemoteErrorsSurfaceWithTheirCode()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        factory.Lister.Failure = new OpennessUnavailableException("not installed");
        using var client = new WorkerClient(factory);

        var exception = await Assert.ThrowsAsync<WorkerRemoteException>(() =>
            client.ListPortalsAsync()
        );

        Assert.Equal(ErrorCodes.OpennessUnavailable, exception.Code);
        Assert.Contains("not installed", exception.Message);
    }

    [Fact]
    public async Task SendAsyncReturnsRemoteErrorsWithoutThrowing()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var client = new WorkerClient(factory);

        var response = await client.SendAsync("doesNotExist");

        Assert.False(response.Ok);
        Assert.Equal(ErrorCodes.UnknownMethod, response.Error!.Code);
    }

    [Fact]
    public async Task CrashFailsTheRequestAndTheNextRequestRestartsTheWorker()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.CrashOnFirstRequest,
            FakeWorkerBehavior.Real
        );
        using var client = new WorkerClient(factory);

        var crash = await Assert.ThrowsAsync<WorkerCrashedException>(() => client.PingAsync());
        var ping = await client.PingAsync();

        Assert.Contains("fake worker stderr", crash.Message);
        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task HangTimesOutKillsTheWorkerAndRestartsOnNextRequest()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.Hang,
            FakeWorkerBehavior.Real
        );
        // The same timeout covers the restarted worker's answer, which a busy runner can delay.
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { RequestTimeout = TimeSpan.FromSeconds(3) }
        );

        await Assert.ThrowsAsync<WorkerTimeoutException>(() => client.PingAsync());
        var ping = await client.PingAsync();

        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task PerCallTimeoutOverridesTheDefault()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Hang);
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { RequestTimeout = TimeSpan.FromMinutes(5) }
        );

        var started = DateTime.UtcNow;
        await Assert.ThrowsAsync<WorkerTimeoutException>(() =>
            client.SendAsync(WorkerMethods.Ping, null, ShortTimeout)
        );

        Assert.True(DateTime.UtcNow - started < TimeSpan.FromSeconds(30));
    }

    [Fact]
    public async Task GarbageResponseIsAProtocolErrorAndRestartsTheWorker()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.Garbage,
            FakeWorkerBehavior.Real
        );
        using var client = new WorkerClient(factory);

        await Assert.ThrowsAsync<WorkerProtocolException>(() => client.PingAsync());
        await client.PingAsync();

        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task MismatchedResponseIdIsAProtocolError()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.WrongId,
            FakeWorkerBehavior.Real
        );
        using var client = new WorkerClient(factory);

        var exception = await Assert.ThrowsAsync<WorkerProtocolException>(() => client.PingAsync());

        Assert.Contains("id", exception.Message);
    }

    [Fact]
    public async Task WorkerThatDiedBeforeTheRequestWasWrittenIsRestartedAndTheRequestResent()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.DeadOnArrival,
            FakeWorkerBehavior.Real
        );
        using var client = new WorkerClient(factory);

        var ping = await client.PingAsync();

        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task WorkerThatKeepsDyingBeforeTheWriteFailsAsCrash()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.DeadOnArrival);
        using var client = new WorkerClient(factory);

        await Assert.ThrowsAsync<WorkerCrashedException>(() => client.PingAsync());

        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task ConcurrentRequestsAreSerializedAndCorrelated()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var client = new WorkerClient(factory);

        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => client.PingAsync()));

        Assert.All(results, ping => Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion));
        Assert.Equal(1, factory.Starts);
    }

    [Fact]
    public async Task DisposedClientRejectsRequests()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        var client = new WorkerClient(factory);
        await client.PingAsync();

        client.Dispose();
        client.Dispose();

        await Assert.ThrowsAsync<ObjectDisposedException>(() => client.PingAsync());
    }

    [Fact]
    public async Task CancellationBeforeSendingThrows()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var client = new WorkerClient(factory);
        using var cts = new CancellationTokenSource();
        cts.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => client.PingAsync(cts.Token));
    }

    [Fact]
    public async Task CancellationWhileStartingInterruptsTheFactory()
    {
        var factory = new CancellableStartFactory();
        using var client = new WorkerClient(factory);
        using var cancellation = new CancellationTokenSource();
        var ping = Task.Run(() => client.PingAsync(cancellation.Token));

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        try
        {
            var finished = await Task.WhenAny(factory.Starting.Task, ping).WaitAsync(timeout.Token);
            if (finished == ping)
            {
                await ping;
            }
            Assert.Same(factory.Starting.Task, finished);

            cancellation.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => ping.WaitAsync(timeout.Token));
            Assert.True(ping.IsCanceled);
        }
        finally
        {
            cancellation.Cancel();
        }
    }

    private sealed class CancellableStartFactory : IWorkerConnectionFactory
    {
        public TaskCompletionSource Starting { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public IWorkerConnection Start() => throw new InvalidOperationException("Startup needs a token.");

        public IWorkerConnection Start(CancellationToken cancellationToken)
        {
            Starting.SetResult();
            if (!cancellationToken.WaitHandle.WaitOne(TimeSpan.FromSeconds(10)))
            {
                throw new TimeoutException("Timed out waiting for startup cancellation.");
            }
            cancellationToken.ThrowIfCancellationRequested();
            throw new InvalidOperationException("Startup continued after cancellation.");
        }
    }

    [Fact]
    public async Task CancellationWhileWaitingKillsTheWorker()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.Hang,
            FakeWorkerBehavior.Real
        );
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { RequestTimeout = TimeSpan.FromMinutes(5) }
        );
        using var cts = new CancellationTokenSource(ShortTimeout);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => client.PingAsync(cts.Token));
        await client.PingAsync();

        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public void DefaultOptionsUseAThirtySecondTimeout()
    {
        Assert.Equal(TimeSpan.FromSeconds(30), new WorkerClientOptions().RequestTimeout);
    }

    [Fact]
    public void OptionsRejectNonPositiveTimeouts()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new WorkerClientOptions { RequestTimeout = TimeSpan.Zero }
        );
    }

    [Fact]
    public void ExceptionsCarryProtocolCodes()
    {
        Assert.Equal("worker_timeout", new WorkerTimeoutException("t").Code);
        Assert.Equal("worker_crashed", new WorkerCrashedException("c").Code);
        Assert.Equal("worker_protocol", new WorkerProtocolException("p").Code);
        Assert.Equal("x", new WorkerRemoteException("x", "m").Code);
    }
}
