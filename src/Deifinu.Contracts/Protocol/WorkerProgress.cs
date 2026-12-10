namespace Deifinu.Contracts.Protocol;

/// <summary>
/// Progress of a running request: <c>{"id":"..","progress":{"done":3,"total":10,"message":".."}}</c>.
/// A worker may send any number of these before the request's one response.
/// </summary>
public sealed class WorkerProgress
{
    public int Done { get; set; }

    /// <summary>Null when the total is not known yet.</summary>
    public int? Total { get; set; }

    public string? Message { get; set; }
}

/// <summary>One line from the worker: a progress report or the final response of a request.</summary>
public sealed class WorkerLine
{
    private WorkerLine(string id, WorkerProgress? progress, RpcResponse? response)
    {
        Id = id;
        Progress = progress;
        Response = response;
    }

    public string Id { get; }

    /// <summary>Set for a progress line.</summary>
    public WorkerProgress? Progress { get; }

    /// <summary>Set for a response line.</summary>
    public RpcResponse? Response { get; }

    internal static WorkerLine ForProgress(string id, WorkerProgress progress) =>
        new(id, progress, null);

    internal static WorkerLine ForResponse(RpcResponse response) =>
        new(response.Id, null, response);
}
