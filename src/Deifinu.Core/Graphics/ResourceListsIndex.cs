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

    public bool Contains(string reference)
    {
        const string prefix = "@Default.";
        var name = reference.StartsWith(prefix, StringComparison.Ordinal)
            ? reference[prefix.Length..]
            : reference;
        return TextLists.ContainsKey(name) || GraphicLists.ContainsKey(name);
    }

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
        CompiledListEntry? Default
)
{
    public string Mode => "value";
}

internal sealed record CompiledListEntry(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? Value,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? From,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? To,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        IReadOnlyDictionary<string, string>? Text,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Graphic
);
