using System;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;

namespace Deifinu.Worker.Dispatch;

/// <summary>Turns one request line into one response line. Free of Siemens types.</summary>
public sealed class WorkerDispatcher
{
    private readonly IPortalLister _portals;

    public WorkerDispatcher(IPortalLister portals) => _portals = portals;

    public string HandleLine(string line) => ProtocolJson.SerializeLine(Handle(line));

    private RpcResponse Handle(string line)
    {
        RpcRequest request;
        try
        {
            request = ProtocolJson.ParseRequest(line);
        }
        catch (ProtocolException exception)
        {
            var id = ProtocolJson.TryReadId(line) ?? string.Empty;
            return RpcResponse.Failure(id, exception.Code, exception.Message);
        }

        try
        {
            return request.Method switch
            {
                WorkerMethods.Ping => RpcResponse.Success(
                    request.Id,
                    PingResultFactory.Create(typeof(WorkerDispatcher).Assembly)
                ),
                WorkerMethods.ListPortals => RpcResponse.Success(
                    request.Id,
                    _portals.ListPortals()
                ),
                _ => RpcResponse.Failure(
                    request.Id,
                    ErrorCodes.UnknownMethod,
                    $"Unknown method '{request.Method}'."
                ),
            };
        }
        catch (OpennessUnavailableException exception)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.OpennessUnavailable,
                exception.Message
            );
        }
        catch (Exception exception)
        {
            // Process boundary: report the failure to the host and keep serving; details go to stderr.
            Console.Error.WriteLine(exception);
            return RpcResponse.Failure(request.Id, ErrorCodes.InternalError, exception.Message);
        }
    }
}
