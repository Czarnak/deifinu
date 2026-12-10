namespace Deifinu.Core.Worker;

public sealed class WorkerClientOptions
{
    private readonly TimeSpan _requestTimeout = TimeSpan.FromSeconds(30);
    private readonly TimeSpan _cancelGrace = TimeSpan.FromSeconds(5);

    public TimeSpan RequestTimeout
    {
        get => _requestTimeout;
        init
        {
            ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(value, TimeSpan.Zero);
            _requestTimeout = value;
        }
    }

    /// <summary>
    /// How long a cancelled or timed-out request may take to answer the cancel notification before the
    /// worker is ended. A worker that answers in time keeps running, with its attached session.
    /// </summary>
    public TimeSpan CancelGrace
    {
        get => _cancelGrace;
        init
        {
            ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(value, TimeSpan.Zero);
            _cancelGrace = value;
        }
    }
}
