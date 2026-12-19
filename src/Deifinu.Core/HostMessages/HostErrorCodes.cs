namespace Deifinu.Core.HostMessages;

/// <summary>Error codes that only the app raises. The worker's own codes are in <c>Deifinu.Contracts</c>.</summary>
public static class HostErrorCodes
{
    /// <summary>A desktop workspace operation is already in progress.</summary>
    public const string WorkspaceBusy = "workspace-busy";
}
