namespace Deifinu.Contracts.Host;

/// <summary>Methods of the host/UI bridge (WebView2 web messages).</summary>
public static class HostMethods
{
    public const string Info = "host.info";
    public const string Doctor = "host.doctor";
    public const string PickVciWorkspace = "host.vci.pickWorkspace";
    public const string PlanVciSession = "host.vci.planSession";
    public const string BuildVciSession = "host.vci.buildSession";
    public const string ReadVciSessionFile = "host.vci.readSessionFile";
}
