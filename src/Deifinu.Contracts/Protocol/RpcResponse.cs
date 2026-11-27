using System.Text.Json;
using System.Text.Json.Serialization;

namespace Deifinu.Contracts.Protocol;

/// <summary><c>{"id":"..","ok":true,"result":{..}}</c> or <c>{"id":"..","ok":false,"error":{..}}</c></summary>
public sealed class RpcResponse
{
    public string Id { get; set; } = string.Empty;

    public bool Ok { get; set; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public JsonElement? Result { get; set; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public RpcError? Error { get; set; }

    public static RpcResponse Success(string id, object result) =>
        new()
        {
            Id = id,
            Ok = true,
            Result = ProtocolJson.ToElement(result),
        };

    public static RpcResponse Failure(string id, string code, string message) =>
        new()
        {
            Id = id,
            Ok = false,
            Error = new RpcError { Code = code, Message = message },
        };
}

public sealed class RpcError
{
    public string Code { get; set; } = string.Empty;

    public string Message { get; set; } = string.Empty;
}
