using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;

namespace Deifinu.App.Bridge;

/// <summary>Answers the web messages of the UI. Same envelope as the worker protocol.</summary>
public sealed class HostBridge(
    string appVersion,
    Func<DoctorResult> runDoctor,
    Func<string?>? pickVciWorkspace = null,
    VciDesktopOptions? vciOptions = null
) : IDisposable
{
    private readonly VciSessionBridge? _vci = pickVciWorkspace is null
        ? null
        : new VciSessionBridge(pickVciWorkspace, vciOptions);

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
                HostMethods.PickVciWorkspace when _vci is not null => _vci.PickWorkspace(request),
                HostMethods.PickCompiledGraphicsFolder when _vci is not null =>
                    _vci.PickCompiledGraphicsFolder(request),
                HostMethods.PlanVciSession when _vci is not null => _vci.Plan(request),
                HostMethods.BuildVciSession when _vci is not null => _vci.Build(request),
                HostMethods.ReadVciSessionFile when _vci is not null => _vci.ReadFile(request),
                HostMethods.ExportVciSession when _vci is not null => _vci.Export(request),
                HostMethods.GetFaceplateRegistry when _vci is not null => _vci.GetRegistry(request),
                HostMethods.PickFaceplateRegistry when _vci is not null => _vci.PickRegistry(
                    request
                ),
                HostMethods.ImportFaceplateCapture when _vci is not null => _vci.ImportCapture(
                    request
                ),
                HostMethods.RememberFaceplateRegistry when _vci is not null =>
                    _vci.RememberRegistry(request),
                HostMethods.ClearFaceplateRegistry when _vci is not null => _vci.ClearRegistry(
                    request
                ),
                HostMethods.ChooseFaceplateContent when _vci is not null =>
                    _vci.ChooseFaceplateContent(request),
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

    public void Dispose() => _vci?.Dispose();

    private HostInfoResult Info() =>
        new()
        {
            AppVersion = appVersion,
            ProtocolVersion = ProtocolInfo.Version,
            Mode = HostInfoResult.DesktopMode,
        };
}
