using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;

namespace Deifinu.App.Bridge;

/// <summary>Answers the web messages of the UI. Same envelope as the worker protocol.</summary>
public sealed class HostBridge(string appVersion, Func<DoctorResult> runDoctor)
{
    /// <summary>
    /// Returns the response JSON, or null when the message does not come from the app origin and is
    /// ignored.
    /// </summary>
    public string? Handle(string source, string messageJson) =>
        AppOrigin.IsAppUri(source) ? ProtocolJson.SerializeLine(Respond(messageJson)) : null;

    private RpcResponse Respond(string messageJson)
    {
        RpcRequest request;
        try
        {
            request = ProtocolJson.ParseRequest(messageJson);
        }
        catch (ProtocolException exception)
        {
            var id = ProtocolJson.TryReadId(messageJson) ?? string.Empty;
            return RpcResponse.Failure(id, exception.Code, exception.Message);
        }

        try
        {
            return request.Method switch
            {
                HostMethods.Info => RpcResponse.Success(request.Id, Info()),
                HostMethods.Doctor => RpcResponse.Success(request.Id, runDoctor()),
                _ => RpcResponse.Failure(
                    request.Id,
                    ErrorCodes.UnknownMethod,
                    $"Unknown method '{request.Method}'."
                ),
            };
        }
        catch (Exception exception)
        {
            // Boundary to the UI: an unanswered request would only show up as a timeout there.
            System.Diagnostics.Trace.TraceError(exception.ToString());
            return RpcResponse.Failure(request.Id, ErrorCodes.InternalError, exception.Message);
        }
    }

    private HostInfoResult Info() =>
        new()
        {
            AppVersion = appVersion,
            ProtocolVersion = ProtocolInfo.Version,
            Mode = HostInfoResult.DesktopMode,
        };
}
