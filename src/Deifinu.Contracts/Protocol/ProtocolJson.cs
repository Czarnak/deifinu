using System;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Deifinu.Contracts.Protocol;

/// <summary>
/// JSON form of the protocol: camelCase, one object per line. The serializer escapes every control
/// character, so a serialized value never contains a line break.
/// </summary>
public static class ProtocolJson
{
    private static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        // The lines travel over stdio and WebView2 messages, never inside HTML: keep text readable.
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Converters =
        {
            new JsonStringEnumConverter(JsonNamingPolicy.CamelCase, allowIntegerValues: false),
        },
    };

    public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);

    public static string SerializeLine(RpcRequest request) => Serialize(request);

    public static string SerializeLine(RpcResponse response) => Serialize(response);

    /// <exception cref="ProtocolException">The line is not a valid request.</exception>
    public static RpcRequest ParseRequest(string line)
    {
        var root = ParseObject(line);
        var id = ReadString(root, "id");
        var method = ReadString(root, "method");
        if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(method))
        {
            throw Invalid("A request needs a non-empty string \"id\" and \"method\".");
        }

        JsonElement? parameters = null;
        if (
            TryGetMember(root, "params", out var element)
            && element.ValueKind != JsonValueKind.Null
        )
        {
            parameters =
                element.ValueKind == JsonValueKind.Object
                    ? element
                    : throw Invalid("\"params\" must be an object or null.");
        }

        return new RpcRequest
        {
            Id = id!,
            Method = method!,
            Params = parameters,
        };
    }

    /// <exception cref="ProtocolException">The line is not a valid response.</exception>
    public static RpcResponse ParseResponse(string line)
    {
        var root = ParseObject(line);
        var id = ReadString(root, "id") ?? throw Invalid("A response needs a string \"id\".");
        if (
            !TryGetMember(root, "ok", out var ok)
            || ok.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
        )
        {
            throw Invalid("A response needs a boolean \"ok\".");
        }

        if (ok.ValueKind == JsonValueKind.True)
        {
            return TryGetMember(root, "result", out var result)
                ? new RpcResponse
                {
                    Id = id,
                    Ok = true,
                    Result = result,
                }
                : throw Invalid("A successful response needs a \"result\".");
        }

        if (!TryGetMember(root, "error", out var error) || error.ValueKind != JsonValueKind.Object)
        {
            throw Invalid("A failed response needs an \"error\" object.");
        }

        var code = ReadString(error, "code");
        var message = ReadString(error, "message");
        return code is null || message is null
            ? throw Invalid("An error needs a string \"code\" and \"message\".")
            : RpcResponse.Failure(id, code, message);
    }

    /// <summary>Best effort id of a line that may not be a valid request, so an error can be correlated.</summary>
    public static string? TryReadId(string line)
    {
        try
        {
            return ReadString(ParseObject(line), "id");
        }
        catch (ProtocolException)
        {
            return null;
        }
    }

    /// <exception cref="ProtocolException">The response is an error, or its result has the wrong shape.</exception>
    public static T ReadResult<T>(RpcResponse response)
        where T : class
    {
        if (!response.Ok)
        {
            throw new ProtocolException(
                response.Error?.Code ?? ErrorCodes.InternalError,
                response.Error?.Message ?? "The request failed without an error message."
            );
        }

        if (response.Result is not { ValueKind: JsonValueKind.Object } result)
        {
            throw Invalid("The result is not a JSON object.");
        }

        try
        {
            return JsonSerializer.Deserialize<T>(result.GetRawText(), Options)
                ?? throw Invalid("The result is empty.");
        }
        catch (JsonException exception)
        {
            throw new ProtocolException(
                ErrorCodes.InvalidRequest,
                "Unexpected result: " + exception.Message,
                exception
            );
        }
    }

    internal static JsonElement ToElement(object value) =>
        JsonSerializer.SerializeToElement(value, value.GetType(), Options);

    private static JsonElement ParseObject(string line)
    {
        try
        {
            using var document = JsonDocument.Parse(line);
            return document.RootElement.ValueKind == JsonValueKind.Object
                ? document.RootElement.Clone()
                : throw Invalid("The line is not a JSON object.");
        }
        // ArgumentException: the line itself holds an unpaired surrogate.
        catch (Exception exception) when (exception is JsonException or ArgumentException)
        {
            throw new ProtocolException(
                ErrorCodes.InvalidRequest,
                "The line is not valid JSON.",
                exception
            );
        }
    }

    // The reader accepts an escaped unpaired surrogate and only fails once the string holding it is
    // decoded, which a property lookup does for property names.
    private static bool TryGetMember(JsonElement owner, string name, out JsonElement value)
    {
        try
        {
            return owner.TryGetProperty(name, out value);
        }
        catch (InvalidOperationException exception)
        {
            throw NotText(exception);
        }
    }

    private static string? ReadString(JsonElement owner, string name)
    {
        if (!TryGetMember(owner, name, out var value) || value.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        try
        {
            return value.GetString();
        }
        catch (InvalidOperationException exception)
        {
            throw NotText(exception);
        }
    }

    private static ProtocolException NotText(InvalidOperationException exception) =>
        new(
            ErrorCodes.InvalidRequest,
            "The line holds a string that is not valid text.",
            exception
        );

    private static ProtocolException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);
}
