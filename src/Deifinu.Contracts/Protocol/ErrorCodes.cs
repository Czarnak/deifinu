namespace Deifinu.Contracts.Protocol;

/// <summary>Error codes carried by a failed <see cref="RpcResponse"/>.</summary>
public static class ErrorCodes
{
    public const string UnknownMethod = "unknown_method";
    public const string InvalidRequest = "invalid_request";
    public const string OpennessUnavailable = "openness_unavailable";
    public const string InternalError = "internal_error";

    /// <summary>A desktop workspace operation is already in progress.</summary>
    public const string WorkspaceBusy = "workspace-busy";

    /// <summary>The host cancelled the request; the worker stopped it and kept running.</summary>
    public const string Cancelled = "cancelled";

    /// <summary>The TIA Portal process, project or device named in the request was not found.</summary>
    public const string TargetNotFound = "target_not_found";

    /// <summary>The attached process, project or device changed or went away; nothing was read.</summary>
    public const string SessionLost = "session_lost";

    /// <summary>A live method was called before <c>session.attach</c>.</summary>
    public const string NotAttached = "not_attached";

    /// <summary>TIA Portal refused Openness access (the access prompt was declined or never answered).</summary>
    public const string OpennessAccessDenied = "openness_access_denied";

    /// <summary>
    /// TIA Portal shows the project but gives Openness no access to it, as when the project uses
    /// products that are not installed.
    /// </summary>
    public const string ProjectNotVisible = "project_not_visible";

    /// <summary>
    /// A compile with save was asked for, but the project already had unsaved changes; nothing was compiled or
    /// saved.
    /// </summary>
    public const string ProjectModified = "project_modified";
}
