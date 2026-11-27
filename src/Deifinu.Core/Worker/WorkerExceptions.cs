namespace Deifinu.Core.Worker;

/// <summary>A worker request that did not produce a result.</summary>
public abstract class WorkerException(string code, string message, Exception? innerException = null)
    : Exception(message, innerException)
{
    public string Code { get; } = code;
}

public sealed class WorkerTimeoutException(string message)
    : WorkerException("worker_timeout", message);

public sealed class WorkerCrashedException(string message, Exception? innerException = null)
    : WorkerException("worker_crashed", message, innerException);

public sealed class WorkerProtocolException(string message, Exception? innerException = null)
    : WorkerException("worker_protocol", message, innerException);

/// <summary>The worker answered with an error; <see cref="WorkerException.Code"/> is the worker's code.</summary>
public sealed class WorkerRemoteException(string code, string message)
    : WorkerException(code, message);
