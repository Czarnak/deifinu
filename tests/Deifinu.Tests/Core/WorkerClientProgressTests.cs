using Deifinu.Contracts.Protocol;
using Deifinu.Core.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Core;

public class WorkerClientProgressTests
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(20);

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

        var timeout = await Assert.ThrowsAsync<WorkerTimeoutException>(() =>
            client.CallAsync<Exported>("wait", timeout: TimeSpan.FromMilliseconds(300))
        );

        Assert.Contains("keeps running", timeout.Message);
        await client.PingAsync();
        Assert.Equal(1, factory.Starts);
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
        // Finishes only once the timeout's cancel has reached it, then ignores the cancel: the
        // result arrives inside the grace. Waiting for the cancel, not a fixed sleep, keeps the
        // order fixed when a loaded test run delays the request's write.
        factory.Handlers["slow"] = (_, context) =>
        {
            context.Cancellation.WaitHandle.WaitOne(Patience);
            return new Exported { Count = 1 };
        };
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions { CancelGrace = Patience }
        );

        var result = await client.CallAsync<Exported>("slow", timeout: TimeSpan.FromSeconds(1));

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
    }

    /// <summary>Reports on the reporting thread; <see cref="Progress{T}"/> would post them later.</summary>
    private sealed class Synchronous<T>(Action<T> report) : IProgress<T>
    {
        public void Report(T value) => report(value);
    }
}
