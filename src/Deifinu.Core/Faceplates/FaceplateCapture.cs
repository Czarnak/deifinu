using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Deifinu.Core.Faceplates;

public sealed record FaceplateFile(string RelativePath, ReadOnlyMemory<byte> Content);

public sealed record FaceplateEntry(
    string Type,
    string Version,
    string ContainedType,
    string ContentHash,
    Guid? VersionGuid,
    IReadOnlyList<FaceplateFile> Files,
    IReadOnlyList<string> MissingGraphics
)
{
    public const string DefinitionPath = "definition.json";

    internal IReadOnlyList<FaceplateDiagnostic> Warnings { get; init; } = [];
}

public enum FaceplateDiagnosticSeverity
{
    Error,
    Warning,
}

public sealed record FaceplateDiagnostic(string Path, string Message)
{
    internal const string AuthorizationWarning = "rdf-authorization-restricted";
    internal const string TagQualityWarning = "rdf-tag-quality";
    internal const string BidirectionalWriteWarning = "rdf-bidirectional-write";

    public string Code { get; init; } = "capture-error";
    public string? ContainedType { get; init; }
    public FaceplateDiagnosticSeverity Severity { get; init; } = FaceplateDiagnosticSeverity.Error;

    // Unknown diagnostics, including new warning codes, require explicit support before registration.
    internal bool IsSimulationWarning =>
        Severity == FaceplateDiagnosticSeverity.Warning
        && Code is TagQualityWarning or BidirectionalWriteWarning or AuthorizationWarning;
}

/// <summary>Reads faceplate definitions and referenced graphics from an existing decoded capture.</summary>
public sealed class FaceplateCapture
{
    internal FaceplateCapture(
        IReadOnlyList<FaceplateEntry> entries,
        IReadOnlyList<FaceplateDiagnostic> diagnostics
    )
    {
        Entries = entries;
        Diagnostics = diagnostics;
    }

    public IReadOnlyList<FaceplateEntry> Entries { get; }

    public IReadOnlyList<FaceplateDiagnostic> Diagnostics { get; }

    internal bool CanRegister => Entries.Count > 0 && Diagnostics.All(issue => issue.IsSimulationWarning);

    public static FaceplateCapture Read(string directory)
    {
        var root = new DirectoryInfo(Path.GetFullPath(directory));
        var entries = new List<FaceplateEntry>();
        var diagnostics = new List<FaceplateDiagnostic>();
        var reader = new FaceplateFileReader();
        foreach (var family in FaceplateFileReader.Directories(root))
        {
            var versions = FaceplateFileReader
                .Directories(family)
                .Where(version => version.Name.StartsWith('v'))
                .ToArray();
            if (versions.Length == 0)
            {
                continue;
            }

            using var metadata = ReadMetadata(reader, family, diagnostics);
            foreach (var version in versions)
            {
                var relative = family.Name + "/" + version.Name;
                try
                {
                    var versionNumber = version.Name[1..];
                    var definition = reader.Read(version.FullName, family.Name + ".json");
                    var xml = reader.TryRead(version.FullName, family.Name + ".xml");
                    var entry = FaceplatePackage.Read(
                        reader,
                        version.FullName,
                        definition,
                        xml,
                        FindGuid(metadata, versionNumber),
                        requireViewerDefinition: true
                    );
                    if (entry.Type != family.Name || entry.Version != versionNumber)
                    {
                        throw new IOException(
                            "Definition identity does not match its capture directory."
                        );
                    }
                    entries.Add(entry);
                    foreach (var missing in entry.MissingGraphics)
                    {
                        diagnostics.Add(new(relative, "Declared graphic is missing: " + missing));
                    }
                }
                catch (Exception error)
                    when (error is IOException or UnauthorizedAccessException or JsonException)
                {
                    diagnostics.Add(new(relative, error.Message));
                }
            }
        }
        if (entries.Count == 0 && diagnostics.Count == 0)
        {
            diagnostics.Add(new(".", "No decoded faceplate versions were found."));
        }
        return new FaceplateCapture(entries.AsReadOnly(), diagnostics.AsReadOnly());
    }

    public FaceplateResolution Resolve(string containedType, string? contentHash = null) =>
        FaceplateResolution.Find(Entries, containedType, contentHash);

    private static JsonDocument? ReadMetadata(
        FaceplateFileReader reader,
        DirectoryInfo family,
        List<FaceplateDiagnostic> diagnostics
    )
    {
        try
        {
            if (reader.TryRead(family.FullName, "_type.json") is not { } bytes)
            {
                return null;
            }
            var document = FaceplatePackage.Parse(bytes);
            if (FaceplatePackage.String(document.RootElement, "name") == family.Name)
            {
                return document;
            }
            document.Dispose();
            throw new IOException(
                "Library metadata identity does not match its capture directory."
            );
        }
        catch (Exception error)
            when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            diagnostics.Add(new(family.Name + "/_type.json", error.Message));
            return null;
        }
    }

    private static Guid? FindGuid(JsonDocument? metadata, string version)
    {
        if (
            metadata is null
            || metadata.RootElement.ValueKind != JsonValueKind.Object
            || !metadata.RootElement.TryGetProperty("versions", out var versions)
            || versions.ValueKind != JsonValueKind.Array
        )
        {
            return null;
        }
        var candidates = versions
            .EnumerateArray()
            .Where(entry => FaceplatePackage.String(entry, "versionNumber") == version)
            .ToArray();
        return
            candidates.Length == 1
            && Guid.TryParse(FaceplatePackage.String(candidates[0], "Guid"), out var guid)
            ? guid
            : null;
    }
}

internal static class FaceplatePackage
{
    public const string DecodedPath = "decoded.xml";

    public static FaceplateEntry Read(
        FaceplateFileReader reader,
        string directory,
        ReadOnlyMemory<byte> definition,
        ReadOnlyMemory<byte>? xml,
        Guid? guid,
        bool requireViewerDefinition
    ) => Read(
        definition,
        xml,
        guid,
        requireViewerDefinition,
        path => reader.TryRead(directory, path)
    );

    internal static FaceplateEntry Create(
        ReadOnlyMemory<byte> definition,
        IReadOnlyDictionary<string, ReadOnlyMemory<byte>> graphics
    ) => Read(
        definition,
        xml: null,
        guid: null,
        requireViewerDefinition: true,
        path => graphics.TryGetValue(path, out var bytes) ? bytes : null
    );

    private static FaceplateEntry Read(
        ReadOnlyMemory<byte> definition,
        ReadOnlyMemory<byte>? xml,
        Guid? guid,
        bool requireViewerDefinition,
        Func<string, ReadOnlyMemory<byte>?> readGraphic
    )
    {
        using var document = Parse(definition);
        var root = document.RootElement;
        var type = String(root, "type");
        var version = String(root, "version");
        var token = String(root, "compiledName");
        if (
            type is null
            || version is null
            || token is null
            || token != ExpectedCompiledName(type, version)
        )
        {
            throw new IOException(
                "Definition lacks an exact type, version and matching compiled token."
            );
        }
        if (requireViewerDefinition)
        {
            FaceplateDefinitionContract.Validate(root);
        }
        var files = new List<FaceplateFile> { new(FaceplateEntry.DefinitionPath, definition) };
        if (xml is { } sourceXml)
        {
            files.Add(new(DecodedPath, sourceXml));
        }

        var missing = new List<string>();
        var graphics = new SortedSet<string>(StringComparer.Ordinal);
        CollectGraphics(root, graphics);
        if (graphics.Count != graphics.Distinct(StringComparer.OrdinalIgnoreCase).Count())
        {
            throw new IOException("Faceplate references graphic paths that differ only by case.");
        }
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hash.AppendData("deifinu-faceplate-content-v1\0"u8);
        using (var canonical = new MemoryStream())
        {
            using (var writer = new Utf8JsonWriter(canonical))
            {
                WriteCanonical(root, writer, rootObject: true);
            }
            Append(hash, canonical.GetBuffer().AsSpan(0, checked((int)canonical.Length)));
        }
        foreach (var graphic in graphics)
        {
            if (readGraphic(graphic) is { } bytes)
            {
                files.Add(new(graphic, bytes));
                Append(hash, Encoding.UTF8.GetBytes(graphic));
                Append(hash, bytes.Span);
            }
            else
            {
                missing.Add(graphic);
            }
        }
        return new FaceplateEntry(
            type,
            version,
            token,
            Convert.ToHexStringLower(hash.GetHashAndReset()),
            guid,
            files.AsReadOnly(),
            missing.AsReadOnly()
        );
    }

    public static string? String(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(property, out var value)
        && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    public static JsonDocument Parse(ReadOnlyMemory<byte> bytes) =>
        JsonDocument.Parse(bytes.Span.StartsWith(Encoding.UTF8.Preamble) ? bytes[3..] : bytes);

    internal static string? ExpectedCompiledName(string type, string version)
    {
        var parts = version.Split('.');
        return
            !string.IsNullOrWhiteSpace(type)
            && parts.Length is >= 2 and <= 4
            && parts.All(part => part.Length > 0 && part.All(char.IsAsciiDigit))
            ? type + "_V_" + version.Replace('.', '_')
            : null;
    }

    private static void CollectGraphics(JsonElement node, SortedSet<string> graphics)
    {
        if (node.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in node.EnumerateArray())
            {
                CollectGraphics(item, graphics);
            }
        }
        else if (node.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in node.EnumerateObject())
            {
                if (
                    property.NameEquals("graphic")
                    && property.Value.ValueKind == JsonValueKind.String
                    && property.Value.GetString() is { Length: > 0 } name
                )
                {
                    var path = name.Replace('\\', '/');
                    if (!path.StartsWith("graphics/", StringComparison.Ordinal))
                    {
                        throw new IOException("A decoded graphic reference is outside graphics/.");
                    }
                    graphics.Add(path);
                }
                else
                {
                    CollectGraphics(property.Value, graphics);
                }
            }
        }
    }

    private static void WriteCanonical(
        JsonElement element,
        Utf8JsonWriter writer,
        bool rootObject = false
    )
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                string? previous = null;
                foreach (
                    var property in element
                        .EnumerateObject()
                        .OrderBy(property => property.Name, StringComparer.Ordinal)
                )
                {
                    if (property.Name == previous)
                    {
                        throw new IOException("Definition has duplicate JSON properties.");
                    }
                    previous = property.Name;
                    if (rootObject && property.NameEquals("source"))
                    {
                        continue;
                    }
                    writer.WritePropertyName(property.Name);
                    WriteCanonical(property.Value, writer);
                }
                writer.WriteEndObject();
                break;
            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in element.EnumerateArray())
                {
                    WriteCanonical(item, writer);
                }
                writer.WriteEndArray();
                break;
            default:
                element.WriteTo(writer);
                break;
        }
    }

    private static void Append(IncrementalHash hash, ReadOnlySpan<byte> data)
    {
        Span<byte> size = stackalloc byte[sizeof(long)];
        BinaryPrimitives.WriteInt64BigEndian(size, data.Length);
        hash.AppendData(size);
        hash.AppendData(data);
    }
}

internal sealed class FaceplateFileReader
{
    internal const int MaximumFileBytes = 16 * 1024 * 1024;
    internal const int MaximumCatalogBytes = 128 * 1024 * 1024;
    private int _bytesRemaining = MaximumCatalogBytes;

    public ReadOnlyMemory<byte> Read(string directory, string relativePath) =>
        TryRead(directory, relativePath)
        ?? throw new FileNotFoundException("Required faceplate file is missing.");

    public ReadOnlyMemory<byte>? TryRead(
        string directory,
        string relativePath,
        FileShare share = FileShare.Read
    )
    {
        var segments = relativePath.Split('/');
        foreach (var segment in segments)
        {
            if (
                segment.Length == 0
                || segment is "." or ".."
                || segment.EndsWith(' ')
                || segment.EndsWith('.')
                || segment.Any(char.IsControl)
                || segment.IndexOfAny(['\\', ':', '"', '<', '>', '|', '?', '*']) >= 0
            )
            {
                throw new IOException("Faceplate file has an unsafe relative path.");
            }
        }
        var path = directory;
        foreach (var segment in segments)
        {
            path = Path.Combine(path, segment);
            if (!Path.Exists(path))
            {
                return null;
            }
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                throw new IOException("Faceplate package files cannot traverse filesystem links.");
            }
        }

        ReadOnlyMemory<byte> result;
        using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, share))
        {
            if (stream.Length > MaximumFileBytes || stream.Length > _bytesRemaining)
            {
                throw new IOException("Faceplate file or catalog exceeds the byte limit.");
            }
            var bytes = new byte[stream.Length];
            stream.ReadExactly(bytes);
            if (stream.ReadByte() != -1)
            {
                throw new IOException("Faceplate file changed while being read.");
            }
            _bytesRemaining -= bytes.Length;
            result = bytes;
        }
        return result;
    }

    public static IEnumerable<DirectoryInfo> Directories(DirectoryInfo parent) =>
        parent
            .EnumerateDirectories(
                "*",
                new EnumerationOptions
                {
                    AttributesToSkip = FileAttributes.ReparsePoint,
                    IgnoreInaccessible = false,
                }
            )
            .OrderBy(child => child.Name, StringComparer.Ordinal);
}
