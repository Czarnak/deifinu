using System.Diagnostics;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.Logging;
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
    public void WorkerBindsGetServiceToTheDeclaringHmiSoftwareType()
    {
        // V21.1 declares GetService on HmiSoftware. A stub that puts it on Software
        // compiles the same call but emits a reference the installed API cannot resolve.
        using var file = File.OpenRead(ProcessWorkerConnectionFactory.DefaultWorkerPath);
        using var worker = new PEReader(file);
        var metadata = worker.GetMetadataReader();
        var owners = new HashSet<string>();
        foreach (var handle in metadata.MemberReferences)
        {
            var member = metadata.GetMemberReference(handle);
            if (member.Parent.Kind != HandleKind.TypeReference
                || !metadata.StringComparer.Equals(member.Name, "GetService"))
                continue;

            var type = metadata.GetTypeReference((TypeReferenceHandle)member.Parent);
            owners.Add($"{metadata.GetString(type.Namespace)}.{metadata.GetString(type.Name)}");
        }

        Assert.DoesNotContain("Siemens.Engineering.HW.Software", owners);
        Assert.Contains("Siemens.Engineering.HmiUnified.HmiSoftware", owners);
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
    public async Task AKilledWorkerProcessIsReplacedAndTheCacheReverifiedOnTheNextRequest()
    {
        // Keep the launch fixture beside the test worker, within the writable build output.
        var temporary = Directory.CreateDirectory(
            Path.Combine(AppContext.BaseDirectory, $"dw-{Guid.NewGuid():N}")
        );
        try
        {
            var paths = ApplicationPaths.Resolve(
                ApplicationMode.Development,
                temporary.FullName,
                temporary.FullName
            );
            var factory = new RecordingFactory(
                ProcessWorkerConnectionFactory.ForApplication(paths)
            );
            using var client = new WorkerClient(factory);
            await client.PingAsync();

            using (var process = Process.GetProcessById(factory.Connections[0].ProcessId!.Value))
            {
                process.Kill();
                await process.WaitForExitAsync();
            }

            var folder = Assert.Single(Directory.GetDirectories(paths.WorkerRoot));
            var worker = Path.Combine(folder, "Deifinu.Worker.exe");
            var pinned = File.GetLastWriteTimeUtc(worker);
            var changed = pinned.AddDays(1);
            await SetTimestampOnceReleasedAsync(worker, changed);
            Assert.Equal(changed, File.GetLastWriteTimeUtc(worker));

            await client.PingAsync();

            Assert.Equal(2, factory.Connections.Count);
            Assert.NotEqual(factory.Connections[0].ProcessId, factory.Connections[1].ProcessId);
            Assert.Equal(pinned, File.GetLastWriteTimeUtc(worker));
        }
        finally
        {
            await OnceReleasedAsync(() => temporary.Delete(recursive: true));
        }
    }

    // A path-based timestamp change can succeed while the executable is still in use.
    private static Task SetTimestampOnceReleasedAsync(string path, DateTime timestamp) =>
        OnceReleasedAsync(() =>
        {
            using var handle = File.OpenHandle(
                path,
                FileMode.Open,
                FileAccess.Write,
                FileShare.None
            );
            File.SetLastWriteTimeUtc(handle, timestamp);
        });

    /// <summary>
    /// Windows can hold an executable briefly after process exit. A persistent lock still fails the test.
    /// </summary>
    private static async Task OnceReleasedAsync(Action change)
    {
        var waited = Stopwatch.StartNew();
        while (true)
        {
            try
            {
                change();
                return;
            }
            catch (Exception exception)
                when (exception is IOException or UnauthorizedAccessException
                    && waited.Elapsed < TimeSpan.FromSeconds(10)
                )
            {
                await Task.Delay(50);
            }
        }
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
    public async Task WorkerLogsGroupSafeEventsBySessionAndKeepProcessStreamsIntact()
    {
        const string privateValue = "private-fixture-value-91312";
        const string stdoutValue = "worker stdout fixture";
        var temporary = Directory.CreateTempSubdirectory("dwlog-");
        try
        {
            using var log = new LocalDiagnosticLog(
                temporary.FullName,
                LocalLogHost.Cli,
                verbose: true
            );
            var shell = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            using (var connection = new ProcessWorkerConnectionFactory(shell, log).Start())
            {
                using var process = Process.GetProcessById(connection.ProcessId!.Value);
                await connection.Input.WriteLineAsync($"echo {privateValue} 1>&2");
                await connection.Input.WriteLineAsync($"echo {stdoutValue}");
                await connection.Input.WriteLineAsync("exit 17");
                var stdout = await connection.Output.ReadToEndAsync();
                await process.WaitForExitAsync();
                connection.Kill();

                Assert.Contains(stdoutValue, stdout);
                Assert.Contains(privateValue, connection.RecentDiagnostics);
            }

            Assert.True(SpinWait.SpinUntil(log.FlushBestEffort, TimeSpan.FromSeconds(5)));
            var files = Directory.GetFiles(
                Path.Combine(temporary.FullName, "logs"),
                "deifinu-*.jsonl"
            );
            var entries = new List<(string Event, Guid Session, int? ExitCode)>();
            foreach (var line in files.SelectMany(File.ReadLines))
            {
                Assert.DoesNotContain(privateValue, line, StringComparison.Ordinal);
                Assert.DoesNotContain(stdoutValue, line, StringComparison.Ordinal);
                using var record = JsonDocument.Parse(line);
                var entry = record.RootElement;
                entries.Add(
                    (
                        entry.GetProperty("event").GetString()!,
                        entry.GetProperty("workerSession").GetGuid(),
                        entry.TryGetProperty("exitCode", out var code) ? code.GetInt32() : null
                    )
                );
            }

            var started = Assert.Single(entries, entry => entry.Event == "workerStarted");
            var exited = Assert.Single(entries, entry => entry.Event == "workerExited");
            Assert.NotEqual(Guid.Empty, started.Session);
            Assert.Contains(entries, entry => entry.Event == "workerStandardError");
            Assert.All(entries, entry => Assert.Equal(started.Session, entry.Session));
            Assert.Equal(17, exited.ExitCode);
        }
        finally
        {
            temporary.Delete(recursive: true);
        }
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

    private sealed class RecordingFactory(ProcessWorkerConnectionFactory? factory = null)
        : IWorkerConnectionFactory
    {
        private readonly ProcessWorkerConnectionFactory _inner = factory ?? new();

        public List<IWorkerConnection> Connections { get; } = [];

        public IWorkerConnection Start()
        {
            var connection = _inner.Start();
            Connections.Add(connection);
            return connection;
        }
    }
}
