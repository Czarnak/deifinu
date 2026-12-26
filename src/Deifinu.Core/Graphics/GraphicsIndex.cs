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

    internal static string Key(int id, string? name) =>
        name ?? FormattableString.Invariant($"graphic-{id}");

    // Keep in sync with the viewer's project graphic lookup and the table in docs/architecture.md.
    internal Dictionary<string, GraphicsIndexEntry> ResolveKeys()
    {
        var matches = Graphics
            .GroupBy(entry => Key(entry.Id, entry.Name), StringComparer.Ordinal)
            .Where(group => !group.Skip(1).Any())
            .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);
        foreach (var diagnostic in Diagnostics ?? [])
        {
            if (diagnostic.Name is not { } key || !matches.TryGetValue(key, out var entry))
                continue;

            var blocked = diagnostic.Code switch
            {
                // A stale VCI association cannot displace a unique compiled name.
                "graphic-name-conflict" =>
                    entry.Name is null || diagnostic.Id is null || diagnostic.Id == entry.Id,
                "invalid-graphic" or "unsupported-graphic" or "unsupported-image-locale"
                    or "graphic-reference-unreadable" => diagnostic.Id is not null,
                _ => false,
            };
            if (blocked)
                matches.Remove(key);
        }
        return matches;
    }
}

/// <summary>Pairs a single export's index with the keys available to lists and faceplates.</summary>
internal sealed class CompiledGraphicLookup(GraphicsIndex index)
{
    private readonly Lazy<IReadOnlyDictionary<string, GraphicsIndexEntry>> _keys =
        new(() => index.ResolveKeys().AsReadOnly());

    public GraphicsIndex Index { get; } = index;
    public IReadOnlyDictionary<string, GraphicsIndexEntry> Keys => _keys.Value;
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
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Id = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Name = null
);
