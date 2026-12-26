using Deifinu.Contracts.Protocol;
using Deifinu.Core.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Core;

public class WorkerClientProgressTests
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(3);

    [Fact]
    public async Task ProgressLinesReachTheCallerBeforeTheResult()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        factory.Handlers["export"] = (_, context) =>
        {
            for (var i = 1; i <= 3; i++)
            {
                context.Report(i, 3, $"Screen {i}");
            }
            return new Exported { Count = 3 };
        };
        using var client = new WorkerClient(factory);
        var reports = new List<WorkerProgress>();

        var result = await client.CallAsync<Exported>(
            "export",
            progress: new Synchronous<WorkerProgress>(reports.Add)
        );

        Assert.Equal(3, result.Count);
        Assert.Equal(["Screen 1", "Screen 2", "Screen 3"], reports.Select(r => r.Message));
        Assert.All(reports, report => Assert.Equal(3, report.Total));
    }

    [Fact]
    public async Task CancellingACooperativeRequestKeepsTheWorkerAndItsState()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var started = new SemaphoreSlim(0);
        factory.Handlers["wait"] = (_, context) => WaitForCancel(context, started);
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { RequestTimeout = Patience }
        );
        using var cts = new CancellationTokenSource();

        var call = client.CallAsync<Exported>("wait", cancellationToken: cts.Token);
        Assert.True(await started.WaitAsync(Patience));
        await cts.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => call);
        await client.PingAsync();
        Assert.Equal(1, factory.Starts);
    }

    [Fact]
    public async Task ATimeoutCancelsACooperativeRequestWithoutEndingTheWorker()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        factory.Handlers["wait"] = (_, context) => WaitForCancel(context, started: null);
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { CancelGrace = Patience }
        );

        // Start the pipes and worker before timing the request that should receive a cancel.
        await client.PingAsync();
        var timeout = await Assert.ThrowsAsync<WorkerTimeoutException>(() =>
            client.CallAsync<Exported>("wait", timeout: RequestTimeout)
        );

        Assert.Contains("keeps running", timeout.Message);
        await client.PingAsync();
        Assert.Equal(1, factory.Starts);
    }

    [Fact]
    public async Task ATimeoutDuringWriteStopsTheWorkerWithoutSendingACancel()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var client = new WorkerClient(factory);
        await client.PingAsync();
        using var blocked = new BlockedWriteInput();
        factory.Current.InputOverride = blocked;

        var timeout = await Assert.ThrowsAsync<WorkerTimeoutException>(() =>
            client.SendAsync("ping", timeout: TimeSpan.FromMilliseconds(300)).WaitAsync(Patience)
        );

        Assert.Contains("stopped", timeout.Message);
        Assert.Equal(1, blocked.Writes);
        Assert.Equal(1, factory.ForcedStops);
        await client.PingAsync();
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task AWorkerThatIgnoresTheCancelIsEndedAfterTheGrace()
    {
        using var factory = new ScriptedWorkerFactory(
            FakeWorkerBehavior.Hang,
            FakeWorkerBehavior.Real
        );
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { CancelGrace = TimeSpan.FromMilliseconds(200) }
        );

        var timeout = await Assert.ThrowsAsync<WorkerTimeoutException>(() =>
            client.SendAsync("ping", timeout: TimeSpan.FromMilliseconds(300))
        );

        Assert.Contains("stopped", timeout.Message);
        await client.PingAsync();
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task AResultThatBeatsTheTimeoutsCancelIsStillReturned()
    {
        using var factory = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        // Return a successful result during the grace period after observing the cancel.
        factory.Handlers["slow"] = (_, context) =>
        {
            var sawCancel = context.Cancellation.WaitHandle.WaitOne(Patience);
            return new Exported { Count = 1, SawCancel = sawCancel };
        };
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { CancelGrace = Patience }
        );

        await client.PingAsync();
        var result = await client.CallAsync<Exported>("slow", timeout: RequestTimeout);

        Assert.True(result.SawCancel);
        Assert.Equal(1, result.Count);
        Assert.Equal(1, factory.Starts);
    }

    [Fact]
    public void CancelGraceMustBePositive()
    {
        Assert.Equal(TimeSpan.FromSeconds(5), new WorkerClientOptions().CancelGrace);
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new WorkerClientOptions { CancelGrace = TimeSpan.Zero }
        );
    }

    private static object WaitForCancel(RequestContext context, SemaphoreSlim? started)
    {
        started?.Release();
        context.Cancellation.WaitHandle.WaitOne(Patience);
        context.Cancellation.ThrowIfCancellationRequested();
        return new Exported();
    }

    private sealed class Exported
    {
        public int Count { get; set; }
        public bool SawCancel { get; set; }
    }

    private sealed class BlockedWriteInput : StringWriter
    {
        public int Writes { get; private set; }

        public override Task WriteLineAsync(string? value)
        {
            Writes++;
            return new TaskCompletionSource().Task;
        }
    }

    /// <summary>Reports on the reporting thread; <see cref="Progress{T}"/> would post them later.</summary>
    private sealed class Synchronous<T>(Action<T> report) : IProgress<T>
    {
        public void Report(T value) => report(value);
    }
}
