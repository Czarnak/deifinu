using System.Globalization;
using System.Text.Json;
using Deifinu.Core.Logging;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class LocalDiagnosticLogTests
{
    [Fact]
    public async Task WritesBoundedTypedFieldsAndRequiresOptInForVerbose()
    {
        using var root = new LogRoot();
        var session = Guid.NewGuid();
        using (var log = new LocalDiagnosticLog(root.Directory, LocalLogHost.Cli, verbose: false))
        {
            log.Write(LocalLogEvent.WorkerStarted, session);
            log.Write(LocalLogEvent.WorkerStandardError, session);
            log.Write(LocalLogEvent.WorkerExited, session, exitCode: 17);
            await Flush(log);
        }

        using (
            var log = new LocalDiagnosticLog(root.Directory, LocalLogHost.Desktop, verbose: true)
        )
        {
            log.Write(LocalLogEvent.WorkerStarted, session);
            await Flush(log);
        }

        var records = ReadRecords(Assert.Single(root.Files));
        Assert.Equal(3, records.Length);
        Assert.Equal("workerStandardError", records[0].GetProperty("event").GetString());
        Assert.Equal("information", records[0].GetProperty("level").GetString());
        Assert.Equal("cli", records[0].GetProperty("host").GetString());
        Assert.Equal(session, records[0].GetProperty("workerSession").GetGuid());
        Assert.False(records[0].TryGetProperty("exitCode", out _));
        Assert.Equal(
            TimeSpan.Zero,
            records[0].GetProperty("timestampUtc").GetDateTimeOffset().Offset
        );
        Assert.Equal(5, records[0].EnumerateObject().Count());
        Assert.Equal("workerExited", records[1].GetProperty("event").GetString());
        Assert.Equal(17, records[1].GetProperty("exitCode").GetInt32());
        Assert.Equal("workerStarted", records[2].GetProperty("event").GetString());
        Assert.Equal("verbose", records[2].GetProperty("level").GetString());
        Assert.Equal("desktop", records[2].GetProperty("host").GetString());
    }

    [Fact]
    public async Task RotatesAtFiveMegabytesAndKeepsFiveUnexpiredFiles()
    {
        using var root = new LogRoot();
        Directory.CreateDirectory(root.LogDirectory);
        var now = DateTimeOffset.UtcNow;
        var expired = root.Seed(now.AddDays(-15), "{}\n");
        var oldest = root.Seed(now.AddHours(-5), "{}\n");
        for (var hour = 4; hour > 1; hour--)
        {
            root.Seed(now.AddHours(-hour), "{}\n");
        }

        var full = root.Seed(now.AddHours(-1), new string(' ', 4_999_997) + "{}\n");
        var unrelated = Path.Combine(root.LogDirectory, "deifinu-personal.jsonl");
        File.WriteAllText(unrelated, "outside the log file format");

        using var log = new LocalDiagnosticLog(root.Directory, LocalLogHost.Cli, verbose: false);
        log.Write(LocalLogEvent.CliStarted);
        await Flush(log);

        Assert.False(File.Exists(expired));
        Assert.False(File.Exists(oldest));
        Assert.Equal(5_000_000L, new FileInfo(full).Length);
        Assert.Equal("outside the log file format", File.ReadAllText(unrelated));
        var ownedFiles = root
            .Files.Where(path => path != unrelated)
            .Order(StringComparer.Ordinal)
            .ToArray();
        Assert.Equal(5, ownedFiles.Length);
        Assert.Equal(
            "cliStarted",
            Assert.Single(ReadRecords(ownedFiles[^1])).GetProperty("event").GetString()
        );
    }

    [Fact]
    public async Task RepairsInterruptedRecordWithoutRemovingCompleteLines()
    {
        using var root = new LogRoot();
        Directory.CreateDirectory(root.LogDirectory);
        var file = root.Seed(
            DateTimeOffset.UtcNow,
            "{\"event\":\"old\"}\n{\"event\":\"interrupted"
        );
        using var log = new LocalDiagnosticLog(
            root.Directory,
            LocalLogHost.Desktop,
            verbose: false
        );
        log.Write(LocalLogEvent.DesktopStarted);
        await Flush(log);

        var records = ReadRecords(file);
        Assert.Equal(2, records.Length);
        Assert.Equal("old", records[0].GetProperty("event").GetString());
        Assert.Equal("desktopStarted", records[1].GetProperty("event").GetString());
        Assert.EndsWith("\n", File.ReadAllText(file));
    }

    [Fact]
    public async Task KeepsRunningAndRecoversAfterAnUnavailableLogDirectory()
    {
        using var root = new LogRoot();
        File.WriteAllText(root.LogDirectory, "existing file");
        using var log = new LocalDiagnosticLog(root.Directory, LocalLogHost.Cli, verbose: false);
        log.Write(LocalLogEvent.CliStarted);
        await Flush(log);

        Assert.Equal("existing file", File.ReadAllText(root.LogDirectory));
        File.Delete(root.LogDirectory);
        log.Write(LocalLogEvent.CliFailed, exitCode: 3);
        await Flush(log);

        var record = Assert.Single(ReadRecords(Assert.Single(root.Files)));
        Assert.Equal("cliFailed", record.GetProperty("event").GetString());
        Assert.Equal(3, record.GetProperty("exitCode").GetInt32());
    }

    [Fact]
    public async Task PreservesCrashAndWorkerExitRecordsDuringRoutineQueuePressure()
    {
        using var root = new LogRoot();
        using var log = new LocalDiagnosticLog(root.Directory, LocalLogHost.Cli, verbose: true);
        var session = Guid.NewGuid();
        const int routineWrites = 4096;

        // Contend the filesystem gate while filling the queue with routine diagnostics.
        using (
            var gate = new FileStream(
                Path.Combine(root.Directory, "logs.lock"),
                FileMode.CreateNew,
                FileAccess.ReadWrite,
                FileShare.None
            )
        )
        {
            for (var index = 0; index < routineWrites; index++)
            {
                log.Write(LocalLogEvent.WorkerStarted, session);
                log.Write(LocalLogEvent.WorkerStandardError, session);
            }

            log.Write(LocalLogEvent.AppDomainUnhandledException);
            log.Write(LocalLogEvent.WorkerExited, session, exitCode: 17);
        }

        await Flush(log, maxAttempts: 50);
        var records = ReadRecords(Assert.Single(root.Files));
        Assert.True(records.Length < routineWrites * 2);
        Assert.Contains(records, record =>
            record.GetProperty("event").GetString() == "appDomainUnhandledException"
        );
        Assert.Contains(records, record =>
            record.GetProperty("event").GetString() == "workerExited"
            && record.GetProperty("workerSession").GetGuid() == session
            && record.GetProperty("exitCode").GetInt32() == 17
        );
    }

    [Fact]
    public async Task TwoHostsAppendCompleteRecordsToTheSameLog()
    {
        using var root = new LogRoot();
        using var desktop = new LocalDiagnosticLog(root.Directory, LocalLogHost.Desktop);
        using var cli = new LocalDiagnosticLog(root.Directory, LocalLogHost.Cli);
        desktop.Write(LocalLogEvent.DesktopStarted);
        await Flush(desktop);
        cli.Write(LocalLogEvent.CliStarted);
        await Flush(cli);

        await Task.WhenAll(
            Task.Run(() => desktop.Write(LocalLogEvent.WebViewStartupFailed)),
            Task.Run(() => cli.Write(LocalLogEvent.CliFailed, exitCode: 2))
        );
        await Flush(desktop);
        await Flush(cli);

        var records = ReadRecords(Assert.Single(root.Files));
        Assert.InRange(records.Length, 3, 4);
        Assert.Equal("desktopStarted", records[0].GetProperty("event").GetString());
        Assert.Equal("cliStarted", records[1].GetProperty("event").GetString());
    }

    private static JsonElement[] ReadRecords(string file) =>
        File.ReadAllLines(file)
            .Select(line =>
            {
                using var document = JsonDocument.Parse(line);
                return document.RootElement.Clone();
            })
            .ToArray();

    private static async Task Flush(LocalDiagnosticLog log, int maxAttempts = 10)
    {
        for (var attempt = 0; attempt < maxAttempts; attempt++)
        {
            if (log.FlushBestEffort())
            {
                return;
            }

            await Task.Delay(TimeSpan.FromMilliseconds(20));
        }

        Assert.Fail("Timed out waiting for the local log writer.");
    }

    private sealed class LogRoot : IDisposable
    {
        private readonly DirectoryInfo _root = System.IO.Directory.CreateTempSubdirectory("ddl-");

        public string Directory => _root.FullName;
        public string LogDirectory => Path.Combine(Directory, "logs");
        public string[] Files => System.IO.Directory.GetFiles(LogDirectory, "deifinu-*.jsonl");

        public string Seed(DateTimeOffset stamp, string body)
        {
            var name =
                "deifinu-"
                + stamp.ToString("yyyyMMdd'T'HHmmssfff'Z'", CultureInfo.InvariantCulture)
                + "-"
                + Guid.NewGuid().ToString("N")
                + ".jsonl";
            var file = Path.Combine(LogDirectory, name);
            File.WriteAllText(file, body);
            return file;
        }

        public void Dispose() => _root.Delete(recursive: true);
    }
}
