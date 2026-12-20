using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Deifinu.Core.Editor;

internal sealed record EditorLiveLinkRequest(JsonElement Batch, bool DryRun);

internal sealed record EditorLiveLinkDiagnostic(
    string Severity,
    string Code,
    string Message,
    string? Screen = null,
    string? Item = null,
    string? Property = null,
    JsonElement? Value = null,
    string? Suggestion = null,
    string? Path = null
);

internal sealed record EditorLiveLinkResult(
    [property: JsonRequired] bool Ok,
    [property: JsonRequired] IReadOnlyList<string> Changed,
    string? Hash,
    [property: JsonRequired] IReadOnlyList<EditorLiveLinkDiagnostic> Diagnostics,
    JsonElement? Data = null
)
{
    public static EditorLiveLinkResult Failure(string code, string message) =>
        new(false, [], null, [new("error", code, message)]);
}

internal static class EditorLiveLinkProtocol
{
    public const int MaximumFrameBytes = 4 * 1024 * 1024;

    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
    };

    public static SecurityIdentifier CurrentUser()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return identity.User
            ?? throw new UnauthorizedAccessException("Windows user SID unavailable.");
    }

    public static string PipeName(string projectRoot, SecurityIdentifier user)
    {
        var root = EditorProjectPaths.FullPath(projectRoot).ToUpperInvariant();
        var key = Encoding.UTF8.GetBytes($"{user.Value}\n{root}");
        return $"deifinu-editor-live-v1-{Convert.ToHexStringLower(SHA256.HashData(key))}";
    }

    public static byte[] Encode<T>(T value)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(value, Json);
        RequireFrameLength(bytes.Length);
        return bytes;
    }

    public static async Task<T> ReadAsync<T>(Stream stream, CancellationToken cancellationToken)
        where T : class
    {
        var header = new byte[sizeof(int)];
        await stream.ReadExactlyAsync(header, cancellationToken).ConfigureAwait(false);
        var length = BinaryPrimitives.ReadInt32LittleEndian(header);
        RequireFrameLength(length);

        var bytes = new byte[length];
        await stream.ReadExactlyAsync(bytes, cancellationToken).ConfigureAwait(false);
        return JsonSerializer.Deserialize<T>(bytes, Json)
            ?? throw new InvalidDataException("The live link message is empty.");
    }

    public static async Task WriteAsync(
        Stream stream,
        byte[] bytes,
        CancellationToken cancellationToken
    )
    {
        var header = new byte[sizeof(int)];
        BinaryPrimitives.WriteInt32LittleEndian(header, bytes.Length);
        await stream.WriteAsync(header, cancellationToken).ConfigureAwait(false);
        await stream.WriteAsync(bytes, cancellationToken).ConfigureAwait(false);
    }

    private static void RequireFrameLength(int length)
    {
        if (length is <= 0 or > MaximumFrameBytes)
        {
            throw new InvalidDataException(
                "The live link message exceeds the 4 MiB limit or is empty."
            );
        }
    }
}
