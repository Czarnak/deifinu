namespace Deifinu.Contracts.Protocol;

/// <summary>Error codes carried by a failed <see cref="RpcResponse"/>.</summary>
public static class ErrorCodes
{
    public const string UnknownMethod = "unknown_method";
    public const string InvalidRequest = "invalid_request";
    public const string OpennessUnavailable = "openness_unavailable";
    public const string InternalError = "internal_error";

    /// <summary>The host cancelled the request; the worker stopped it and kept running.</summary>
    public const string Cancelled = "cancelled";
}
