namespace Deifinu.Core.Worker;

/// <summary>A running worker: lines go to <see cref="Input"/> and come back on <see cref="Output"/>.</summary>
public interface IWorkerConnection : IDisposable
{
    TextWriter Input { get; }

    TextReader Output { get; }

    bool HasExited { get; }

    int? ProcessId { get; }

    /// <summary>The last error output of the worker, for crash reports.</summary>
    string RecentDiagnostics { get; }

    /// <summary>Ends the worker, which also ends a pending read of <see cref="Output"/>. Safe to repeat.</summary>
    void Kill();
}

public interface IWorkerConnectionFactory
{
    /// <exception cref="WorkerCrashedException">The worker cannot be started.</exception>
    IWorkerConnection Start();

    IWorkerConnection Start(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Start();
    }
}
