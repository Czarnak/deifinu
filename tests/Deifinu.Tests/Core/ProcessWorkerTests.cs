using System.Diagnostics;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Worker;
using Xunit;

namespace Deifinu.Tests.Core;

/// <summary>
/// End to end against the real worker process copied to worker\ next to the tests. Only "ping" and
/// unknown methods are sent: nothing here looks for or touches TIA Portal.
/// </summary>
public sealed class ProcessWorkerTests
{
    [Fact]
    public void DefaultWorkerPathIsTheWorkerFolderNextToTheApplication()
    {
        Assert.Equal(
            Path.Combine(AppContext.BaseDirectory, "worker", "Deifinu.Worker.exe"),
            ProcessWorkerConnectionFactory.DefaultWorkerPath
        );
    }

    [Fact]
    public async Task PingReachesTheRealWorker()
    {
        using var client = new WorkerClient(new ProcessWorkerConnectionFactory());

        var ping = await client.PingAsync();
        var unknown = await client.SendAsync("doesNotExist");

        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.StartsWith(".NET Framework", ping.Framework);
        Assert.True(ping.Is64Bit);
        Assert.Equal(ErrorCodes.UnknownMethod, unknown.Error!.Code);
    }

    [Fact]
    public async Task AKilledWorkerProcessIsReplacedOnTheNextRequest()
    {
        var factory = new RecordingFactory();
        using var client = new WorkerClient(factory);
        await client.PingAsync();

        using (var process = Process.GetProcessById(factory.Connections[0].ProcessId!.Value))
        {
            process.Kill();
            await process.WaitForExitAsync();
        }

        await client.PingAsync();

        Assert.Equal(2, factory.Connections.Count);
        Assert.NotEqual(factory.Connections[0].ProcessId, factory.Connections[1].ProcessId);
    }

    [Fact]
    public async Task DisposingTheClientEndsTheWorkerProcess()
    {
        var factory = new RecordingFactory();
        var client = new WorkerClient(factory);
        await client.PingAsync();
        using var process = Process.GetProcessById(factory.Connections[0].ProcessId!.Value);

        client.Dispose();

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)));
        Assert.True(factory.Connections[0].HasExited);
    }

    [Fact]
    public async Task AWorkerThatExitsReportsItsErrorOutput()
    {
        // cmd.exe stands in for a worker that complains on stderr and dies.
        var shell = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        using var connection = new ProcessWorkerConnectionFactory(shell).Start();

        await connection.Input.WriteLineAsync("echo worker exploded 1>&2");
        await connection.Input.WriteLineAsync("exit");
        await connection.Output.ReadToEndAsync();
        connection.Kill();

        Assert.True(connection.HasExited);
        Assert.Contains("worker exploded", connection.RecentDiagnostics);
    }

    [Fact]
    public async Task AMissingWorkerIsReportedWithItsPath()
    {
        var missing = Path.Combine(AppContext.BaseDirectory, "nowhere", "Deifinu.Worker.exe");
        using var client = new WorkerClient(new ProcessWorkerConnectionFactory(missing));

        var exception = await Assert.ThrowsAsync<WorkerCrashedException>(() => client.PingAsync());

        Assert.Contains(missing, exception.Message);
    }

    [Fact]
    public async Task AFileThatCannotBeStartedIsReported()
    {
        var notAProgram = Path.GetTempFileName();
        try
        {
            using var client = new WorkerClient(new ProcessWorkerConnectionFactory(notAProgram));

            var exception = await Assert.ThrowsAsync<WorkerCrashedException>(() =>
                client.PingAsync()
            );

            Assert.Contains(notAProgram, exception.Message);
        }
        finally
        {
            File.Delete(notAProgram);
        }
    }

    private sealed class RecordingFactory : IWorkerConnectionFactory
    {
        private readonly ProcessWorkerConnectionFactory _inner = new();

        public List<IWorkerConnection> Connections { get; } = [];

        public IWorkerConnection Start()
        {
            var connection = _inner.Start();
            Connections.Add(connection);
            return connection;
        }
    }
}
