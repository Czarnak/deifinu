using System.Text.Json.Serialization;

namespace Deifinu.Core.Graphics;

/// <summary>Bundle path shared by the compiled exporter and desktop session bridge.</summary>
public static class ResourceListsIndex
{
    public const string RelativePath = "lists/index.json";
}

internal sealed record CompiledListIndex(
    IReadOnlyDictionary<string, CompiledListDefinition> TextLists,
    IReadOnlyDictionary<string, CompiledListDefinition> GraphicLists
)
{
    public string SchemaVersion => "0.4";

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<int>? BlockedTextIds { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<int>? BlockedGraphicIds { get; init; }

    internal IEnumerable<string> Languages =>
        TextLists
            .Values.SelectMany(list =>
                list.Entries.Append(list.Default).OfType<CompiledListEntry>()
            )
            .SelectMany(entry => entry.Text!.Keys);
}

internal sealed record CompiledListDefinition(
    int ObjectId,
    int Id,
    IReadOnlyList<CompiledListEntry> Entries,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        CompiledListEntry? Default,
    string Mode
);

internal sealed record CompiledListEntry(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? Value,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? From,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? To,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        IReadOnlyDictionary<string, string>? Text,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Graphic
);
