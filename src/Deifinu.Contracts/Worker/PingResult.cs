namespace Deifinu.Contracts.Worker;

public sealed class PingResult
{
    public string ProtocolVersion { get; set; } = string.Empty;

    public string WorkerVersion { get; set; } = string.Empty;

    public string Framework { get; set; } = string.Empty;

    public bool Is64Bit { get; set; }
}
