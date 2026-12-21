namespace Deifinu.Rdf;

internal enum RdfGraphicFormat
{
    Png,
    Svg,
}

internal sealed record RdfGraphicAsset(
    int Id,
    string? Name,
    RdfGraphicFormat Format,
    ReadOnlyMemory<byte> Bytes,
    int? Width = null,
    int? Height = null
);

internal enum RdfListKind
{
    Text,
    Graphic,
}

internal enum RdfListMode
{
    Value,
    BitNumber,
    Bit,
}

internal sealed record RdfResourceList(
    int ObjectId,
    int Id,
    string Name,
    RdfListKind Kind,
    RdfListMode Mode,
    IReadOnlyList<RdfListEntry> Entries,
    RdfListEntry? Default = null
);

internal sealed record RdfListEntry(
    double? Value = null,
    double? From = null,
    double? To = null,
    IReadOnlyDictionary<string, string>? Text = null,
    string? Graphic = null,
    int? GraphicId = null,
    int? GraphicCollectionId = null
);
