using System.IO.Pipes;
using System.Text;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Worker;
using Deifinu.Worker.Dispatch;

namespace Deifinu.Tests.Core;

/// <summary>How a fake worker behaves after it reads a request line.</summary>
internal enum FakeWorkerBehavior
{
    /// <summary>Runs the real worker loop and dispatcher (Siemens-free) with fake handlers.</summary>
    Real,

    /// <summary>Reads one request and exits without answering, like a crash.</summary>
    CrashOnFirstRequest,

    /// <summary>Reads requests and never answers.</summary>
    Hang,

    /// <summary>Answers with a line that is not JSON.</summary>
    Garbage,

    /// <summary>Answers with a well-formed response for a different id.</summary>
    WrongId,

    /// <summary>Exits before reading anything; writes to it fail.</summary>
    DeadOnArrival,
}

/// <summary>
/// An in-process worker connected through real anonymous pipes, so the client exercises the same
/// stream code paths as with a child process. Closing the host's write end is how "kill" ends the fake.
/// </summary>
internal sealed class InProcessWorkerConnection : IWorkerConnection
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private readonly AnonymousPipeServerStream _hostToWorker;
    private readonly AnonymousPipeClientStream _workerReads;
    private readonly AnonymousPipeServerStream _workerToHost;
    private readonly AnonymousPipeClientStream _hostReads;
    private readonly Task _worker;
    private readonly TextWriter _input;
    private int _killed;

    public InProcessWorkerConnection(
        FakeWorkerBehavior behavior,
        IPortalLister lister,
        IReadOnlyDictionary<string, WorkerHandler>? handlers = null
    )
    {
        _hostToWorker = new AnonymousPipeServerStream(PipeDirection.Out);
        _workerReads = new AnonymousPipeClientStream(
            PipeDirection.In,
            _hostToWorker.ClientSafePipeHandle
        );
        _workerToHost = new AnonymousPipeServerStream(PipeDirection.Out);
        _hostReads = new AnonymousPipeClientStream(
            PipeDirection.In,
            _workerToHost.ClientSafePipeHandle
        );

        _input = new StreamWriter(_hostToWorker, Utf8NoBom) { AutoFlush = false, NewLine = "\n" };
        Output = new StreamReader(_hostReads, Utf8NoBom);

        if (behavior == FakeWorkerBehavior.DeadOnArrival)
        {
            _workerReads.Dispose();
            _workerToHost.Dispose();
            _worker = Task.CompletedTask;
            return;
        }

        // The loop blocks for the worker's whole life. On a pool thread it would starve the other tests.
        _worker = Task.Factory.StartNew(
            () => RunWorker(behavior, lister, handlers),
            CancellationToken.None,
            TaskCreationOptions.LongRunning,
            TaskScheduler.Default
        );
    }

    public TextWriter Input => InputOverride ?? _input;

    internal TextWriter? InputOverride { get; set; }

    public TextReader Output { get; }

    public bool HasExited => _worker.IsCompleted;

    public int? ProcessId => null;

    public string RecentDiagnostics => "fake worker stderr";

    internal bool WasKilled => Volatile.Read(ref _killed) != 0;

    internal Task Exited => _worker;

    public void Kill()
    {
        if (Interlocked.Exchange(ref _killed, 1) == 1)
        {
            return;
        }

        try
        {
            _hostToWorker.Dispose();
        }
        catch (IOException)
        {
            // The worker already closed its read end.
        }

        _worker.Wait(TimeSpan.FromSeconds(5));
    }

    public void Dispose()
    {
        if (!HasExited)
        {
            Kill();
        }
        Output.Dispose();
    }

    private void RunWorker(
        FakeWorkerBehavior behavior,
        IPortalLister lister,
        IReadOnlyDictionary<string, WorkerHandler>? handlers
    )
    {
        using var reader = new StreamReader(_workerReads, Utf8NoBom);
        using var writer = new StreamWriter(_workerToHost, Utf8NoBom) { NewLine = "\n" };
        try
        {
            if (behavior == FakeWorkerBehavior.Real)
            {
                WorkerLoop.Run(reader, writer, new WorkerDispatcher(lister, handlers));
                return;
            }

            string? line;
            while ((line = reader.ReadLine()) is not null)
            {
                switch (behavior)
                {
                    case FakeWorkerBehavior.CrashOnFirstRequest:
                        return;
                    case FakeWorkerBehavior.Hang:
                        continue;
                    case FakeWorkerBehavior.Garbage:
                        writer.WriteLine("this is not json");
                        writer.Flush();
                        break;
                    case FakeWorkerBehavior.WrongId:
                        writer.WriteLine(
                            ProtocolJson.SerializeLine(
                                RpcResponse.Success("not-" + ProtocolJson.TryReadId(line), new { })
                            )
                        );
                        writer.Flush();
                        break;
                }
            }
        }
        catch (IOException)
        {
            // Host side went away.
        }
    }
}

internal sealed class FakePortalLister : IPortalLister
{
    public ListPortalsResult Result { get; set; } = new();

    public Exception? Failure { get; set; }

    public ListPortalsResult ListPortals() => Failure is null ? Result : throw Failure;
}

/// <summary>Hands out one fake worker per start, following a script of behaviors (the last one repeats).</summary>
internal sealed class ScriptedWorkerFactory : IWorkerConnectionFactory, IDisposable
{
    private readonly Queue<FakeWorkerBehavior> _script;
    private readonly List<InProcessWorkerConnection> _started = new();
    private FakeWorkerBehavior _last;

    public ScriptedWorkerFactory(params FakeWorkerBehavior[] script)
    {
        _script = new Queue<FakeWorkerBehavior>(script);
        _last = script.Length == 0 ? FakeWorkerBehavior.Real : script[^1];
    }

    public FakePortalLister Lister { get; } = new();

    /// <summary>Extra methods the real dispatcher answers, standing in for Openness-backed ones.</summary>
    public Dictionary<string, WorkerHandler> Handlers { get; } = new();

    public int Starts => _started.Count;

    public int ForcedStops => _started.Count(connection => connection.WasKilled);

    public InProcessWorkerConnection Current => _started[^1];

    public IWorkerConnection Start()
    {
        var behavior = _script.Count > 0 ? _script.Dequeue() : _last;
        _last = behavior;
        var connection = new InProcessWorkerConnection(behavior, Lister, Handlers);
        _started.Add(connection);
        return connection;
    }

    public void Dispose()
    {
        foreach (var connection in _started)
        {
            connection.Dispose();
        }
    }
}
