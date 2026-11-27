namespace Deifinu.Core.Worker;

public sealed class WorkerClientOptions
{
    private readonly TimeSpan _requestTimeout = TimeSpan.FromSeconds(30);

    public TimeSpan RequestTimeout
    {
        get => _requestTimeout;
        init
        {
            ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(value, TimeSpan.Zero);
            _requestTimeout = value;
        }
    }
}
