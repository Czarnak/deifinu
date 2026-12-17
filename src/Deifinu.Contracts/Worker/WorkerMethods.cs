namespace Deifinu.Contracts.Worker;

public static class WorkerMethods
{
    public const string Ping = "ping";
    public const string ListPortals = "listPortals";

    /// <summary>Attaches to a running TIA Portal and its open project; returns the Unified HMI devices.</summary>
    public const string SessionAttach = "session.attach";

    /// <summary>Releases the acknowledged TIA attachment or confirms that the worker is idle.</summary>
    public const string SessionDetach = "session.detach";

    /// <summary>Exports screens, tag tables and scripts of one Unified device into a work folder (read only).</summary>
    public const string HmiExport = "hmi.export";

    /// <summary>
    /// Creates a scratch screen with one item of each probed type, reads every attribute, then deletes the screen.
    /// Changes the project: only with <c>allowProjectChanges</c>, in a disposable project.
    /// </summary>
    public const string HmiProbeDefaults = "hmi.probeDefaults";

    /// <summary>
    /// Compiles one Unified device's HMI software (live-Openness W2 spike). Rewrites compiled output in the project
    /// folder: only with <c>allowProjectChanges</c>.
    /// </summary>
    public const string HmiCompile = "hmi.compile";
}
