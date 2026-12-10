namespace Deifinu.Contracts.Worker;

public static class WorkerMethods
{
    public const string Ping = "ping";
    public const string ListPortals = "listPortals";

    /// <summary>Attaches to a running TIA Portal and its open project; returns the Unified HMI devices.</summary>
    public const string SessionAttach = "session.attach";
}
