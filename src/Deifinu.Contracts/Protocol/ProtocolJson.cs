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
    public const string CancelMethod = "cancel";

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

    /// <summary><c>{"id":"..","progress":{..}}</c>: progress of the request with this id.</summary>
    public static string SerializeProgressLine(string id, WorkerProgress progress) =>
        Serialize(new { id, progress });

    /// <summary>
    /// <c>{"method":"cancel","params":{"id":".."}}</c>: a notification without an id of its own, asking the
    /// worker to stop the request with this id. The worker answers the cancelled request, never the notification.
    /// </summary>
    public static string SerializeCancelLine(string id) =>
        Serialize(new { method = CancelMethod, @params = new { id } });

    /// <summary>True for a well-formed cancel notification; <paramref name="id"/> names the request to stop.</summary>
    public static bool TryParseCancel(string line, out string id)
    {
        id = string.Empty;
        try
        {
            var root = ParseObject(line);
            if (
                TryGetMember(root, "id", out _)
                || ReadString(root, "method") != CancelMethod
                || !TryGetMember(root, "params", out var parameters)
                || parameters.ValueKind != JsonValueKind.Object
                || ReadString(parameters, "id") is not { Length: > 0 } target
            )
            {
                return false;
            }

            id = target;
            return true;
        }
        catch (ProtocolException)
        {
            return false;
        }
    }

    /// <summary>Reads a worker line, which is either a progress report or a response.</summary>
    /// <exception cref="ProtocolException">The line is neither.</exception>
    public static WorkerLine ParseWorkerLine(string line)
    {
        var root = ParseObject(line);
        if (!TryGetMember(root, "progress", out var progress))
        {
            return WorkerLine.ForResponse(ParseResponse(line));
        }

        var id = ReadString(root, "id") ?? throw Invalid("A progress line needs a string \"id\".");
        if (progress.ValueKind != JsonValueKind.Object)
        {
            throw Invalid("\"progress\" must be an object.");
        }

        try
        {
            return WorkerLine.ForProgress(
                id,
                JsonSerializer.Deserialize<WorkerProgress>(progress.GetRawText(), Options)
                    ?? throw Invalid("\"progress\" is empty.")
            );
        }
        catch (JsonException exception)
        {
            throw new ProtocolException(
                ErrorCodes.InvalidRequest,
                "Unexpected progress: " + exception.Message,
                exception
            );
        }
    }

    /// <summary>Reads typed request parameters; a missing <c>params</c> reads as an empty object.</summary>
    /// <exception cref="ProtocolException">The parameters have the wrong shape.</exception>
    public static T ReadParams<T>(RpcRequest request)
        where T : class, new()
    {
        if (request.Params is not { } parameters)
        {
            return new T();
        }

        try
        {
            return JsonSerializer.Deserialize<T>(parameters.GetRawText(), Options) ?? new T();
        }
        catch (JsonException exception)
        {
            throw new ProtocolException(
                ErrorCodes.InvalidRequest,
                $"Invalid parameters for \"{request.Method}\": {exception.Message}",
                exception
            );
        }
    }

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
