using System.Text.Json.Serialization;

namespace Deifinu.Core.Graphics;

public sealed record GraphicsIndex(
    GraphicsSource Source,
    IReadOnlyList<GraphicsIndexEntry> Graphics,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<GraphicsIndexDiagnostic>? Diagnostics = null
)
{
    public const string RelativePath = "graphics/index.json";
}

public sealed record GraphicsSource(
    string Kind,
    string? Device,
    DateTimeOffset? CompiledAt,
    string? Tool
);

public sealed record GraphicsIndexEntry(
    string? Name,
    int Id,
    string File,
    string Format,
    int? Width,
    int? Height,
    int Bytes,
    string Sha256
);

public sealed record GraphicsIndexDiagnostic(
    string Code,
    string Message,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    int? Id = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? Name = null
);
