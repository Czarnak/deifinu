using System;
using System.Collections.Generic;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;

namespace Deifinu.Worker.Dispatch;

/// <summary>Answers one request. The result is serialized as the response's <c>result</c>.</summary>
public delegate object WorkerHandler(RpcRequest request, RequestContext context);

/// <summary>Turns one request line into one response line. Free of Siemens types.</summary>
public sealed class WorkerDispatcher
{
    private readonly Dictionary<string, WorkerHandler> _handlers = new(StringComparer.Ordinal);

    /// <param name="portals">Answers <c>listPortals</c>.</param>
    /// <param name="handlers">Further methods, such as the live-session methods.</param>
    public WorkerDispatcher(
        IPortalLister portals,
        IReadOnlyDictionary<string, WorkerHandler>? handlers = null
    )
    {
        _handlers[WorkerMethods.Ping] = (_, _) =>
            PingResultFactory.Create(typeof(WorkerDispatcher).Assembly);
        _handlers[WorkerMethods.ListPortals] = (_, _) => portals.ListPortals();
        if (handlers is not null)
        {
            foreach (var handler in handlers)
            {
                _handlers[handler.Key] = handler.Value;
            }
        }
    }

    public string HandleLine(string line) => HandleLine(line, RequestContext.None);

    public string HandleLine(string line, RequestContext context) =>
        ProtocolJson.SerializeLine(Handle(line, context));

    private RpcResponse Handle(string line, RequestContext context)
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

        if (!_handlers.TryGetValue(request.Method, out var handler))
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.UnknownMethod,
                $"Unknown method '{request.Method}'."
            );
        }

        try
        {
            return RpcResponse.Success(request.Id, handler(request, context));
        }
        catch (OperationCanceledException) when (context.Cancellation.IsCancellationRequested)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.Cancelled,
                $"\"{request.Method}\" was cancelled."
            );
        }
        catch (WorkerRequestException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (ProtocolException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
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
