using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;

namespace Deifinu.Core.Logging;

public enum LocalLogHost
{
    Desktop,
    Cli,
}

public enum LocalLogEvent
{
    DesktopStarted,
    CliStarted,
    DispatcherUnhandledException,
    AppDomainUnhandledException,
    UnobservedTaskException,
    WebViewStartupFailed,
    BridgeRequestFailed,
    CliFailed,
    WorkerStarted,
    WorkerStartFailed,
    WorkerStandardError,
    WorkerExited,
}

/// <summary>Queues bounded, local-only diagnostic records with no free-form payloads.</summary>
public sealed class LocalDiagnosticLog : IDisposable
{
    private const int QueueCapacity = 256;

    // Keep room for failure records and flush barriers when routine diagnostics arrive in bursts.
    private const int ReservedFailureSlots = 24;
    private const int ReservedFlushSlots = 4;
    private static readonly TimeSpan FlushBudget = TimeSpan.FromMilliseconds(200);
    private static readonly JsonSerializerOptions RecordJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Converters =
        {
            new JsonStringEnumConverter<LocalLogHost>(
                JsonNamingPolicy.CamelCase,
                allowIntegerValues: false
            ),
            new JsonStringEnumConverter<LocalLogEvent>(
                JsonNamingPolicy.CamelCase,
                allowIntegerValues: false
            ),
            new JsonStringEnumConverter<Level>(
                JsonNamingPolicy.CamelCase,
                allowIntegerValues: false
            ),
        },
    };

    private readonly LocalLogHost _host;
    private readonly bool _verbose;
    private readonly RollingLogFiles _files;
    private readonly Channel<QueueItem> _queue;
    private readonly Task _writer;
    private int _queuedRecords;
    private int _queuedFlushes;

    public LocalDiagnosticLog(string dataRoot, LocalLogHost host, bool? verbose = null)
    {
        if (!Enum.IsDefined(host))
        {
            throw new ArgumentOutOfRangeException(nameof(host), host, null);
        }

        _host = host;
        _verbose = verbose
            ?? string.Equals(
                Environment.GetEnvironmentVariable("DEIFINU_LOG_LEVEL"),
                "verbose",
                StringComparison.OrdinalIgnoreCase
            );
        _files = new RollingLogFiles(dataRoot);
        _queue = Channel.CreateBounded<QueueItem>(
            new BoundedChannelOptions(QueueCapacity)
            {
                SingleReader = true,
                FullMode = BoundedChannelFullMode.Wait,
            }
        );
        _writer = Task.Run(WriteQueuedRecords);
    }

    public void Write(LocalLogEvent eventId, Guid? workerSession = null, int? exitCode = null)
    {
        var (level, isCritical) = GetPolicy(eventId);
        var limit = QueueCapacity - ReservedFlushSlots - (isCritical ? 0 : ReservedFailureSlots);
        if (
            !Enum.IsDefined(eventId)
            || (level == Level.Verbose && !_verbose)
            || !TryReserve(ref _queuedRecords, limit)
        )
        {
            return;
        }

        var record = new LogRecord(
            DateTimeOffset.UtcNow,
            level,
            _host,
            eventId,
            workerSession,
            exitCode
        );
        if (!_queue.Writer.TryWrite(new QueueItem(record)))
        {
            Interlocked.Decrement(ref _queuedRecords);
        }
    }

    /// <summary>Allows a short interval for queued writes before process shutdown.</summary>
    public bool FlushBestEffort()
    {
        if (!TryReserve(ref _queuedFlushes, ReservedFlushSlots))
        {
            return false;
        }

        var processed = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        if (!_queue.Writer.TryWrite(new(Barrier: processed)))
        {
            Interlocked.Decrement(ref _queuedFlushes);
            return false;
        }

        return processed.Task.Wait(FlushBudget);
    }

    public void Dispose()
    {
        if (!_queue.Writer.TryComplete())
        {
            return;
        }

        try
        {
            _writer.Wait(FlushBudget);
        }
        catch (AggregateException)
        {
            // Diagnostics must not replace the application's exit path.
        }
    }

    private async Task WriteQueuedRecords()
    {
        await foreach (var item in _queue.Reader.ReadAllAsync().ConfigureAwait(false))
        {
            if (item.Record is { } record)
            {
                Interlocked.Decrement(ref _queuedRecords);
                var bytes = JsonSerializer.SerializeToUtf8Bytes(record, RecordJson);
                await _files.AppendAsync(bytes).ConfigureAwait(false);
            }
            else if (item.Barrier is { } barrier)
            {
                Interlocked.Decrement(ref _queuedFlushes);
                barrier.TrySetResult();
            }
        }
    }

    private static bool TryReserve(ref int count, int limit)
    {
        var pending = Volatile.Read(ref count);
        while (pending < limit)
        {
            var actual = Interlocked.CompareExchange(ref count, pending + 1, pending);
            if (actual == pending)
            {
                return true;
            }

            pending = actual;
        }

        return false;
    }

    private static (Level Level, bool IsCritical) GetPolicy(LocalLogEvent eventId) =>
        eventId switch
        {
            LocalLogEvent.WorkerStarted => (Level.Verbose, false),
            LocalLogEvent.WorkerExited => (Level.Information, true),
            LocalLogEvent.BridgeRequestFailed => (Level.Error, false),
            LocalLogEvent.DispatcherUnhandledException
            or LocalLogEvent.AppDomainUnhandledException
            or LocalLogEvent.UnobservedTaskException
            or LocalLogEvent.WebViewStartupFailed
            or LocalLogEvent.CliFailed
            or LocalLogEvent.WorkerStartFailed => (Level.Error, true),
            _ => (Level.Information, false),
        };

    private enum Level
    {
        Information,
        Verbose,
        Error,
    }

    private sealed record LogRecord(
        DateTimeOffset TimestampUtc,
        Level Level,
        LocalLogHost Host,
        LocalLogEvent Event,
        Guid? WorkerSession,
        int? ExitCode
    );

    private readonly record struct QueueItem(
        LogRecord? Record = null,
        TaskCompletionSource? Barrier = null
    );
}
