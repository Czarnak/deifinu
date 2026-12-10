namespace Deifinu.Contracts.Worker;

public static class WorkerMethods
{
    public const string Ping = "ping";
    public const string ListPortals = "listPortals";

    /// <summary>Attaches to a running TIA Portal and its open project; returns the Unified HMI devices.</summary>
    public const string SessionAttach = "session.attach";

    /// <summary>Exports screens, tag tables and scripts of one Unified device into a work folder (read only).</summary>
    public const string HmiExport = "hmi.export";
}
