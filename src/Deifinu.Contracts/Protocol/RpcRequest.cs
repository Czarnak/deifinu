using System.Text.Json;

namespace Deifinu.Contracts.Protocol;

/// <summary><c>{"id":"..","method":"..","params":{..}|null}</c></summary>
public sealed class RpcRequest
{
    public string Id { get; set; } = string.Empty;

    public string Method { get; set; } = string.Empty;

    public JsonElement? Params { get; set; }

    public static RpcRequest Create(string id, string method, object? parameters = null) =>
        new()
        {
            Id = id,
            Method = method,
            Params = parameters is null ? null : ProtocolJson.ToElement(parameters),
        };
}
