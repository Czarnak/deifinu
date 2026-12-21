namespace Deifinu.Rdf;

internal sealed record RdfGraphicPayload(
    int Id,
    uint FormatCode,
    ReadOnlyMemory<byte> Bytes,
    bool HasSupportedPayload = true
);

/// <summary>Reads the observed 512/517 graphics layout. Payload validation belongs to the asset writer.</summary>
internal sealed record RdfGraphicsLibrary(
    uint CollectionId,
    uint LocaleId,
    IReadOnlyList<RdfGraphicPayload> Entries
)
{
    public const uint NeutralLocaleId = 127;
    public const uint PngFormatCode = 5;
    public const uint SvgFormatCode = 6;

    private const uint LibraryCatalogId = 512;
    private const uint ImageCatalogId = 517;
    private const uint ImageLayoutMarker = 0x00086b03;
    private const byte ImagePayloadTag = 0x15;
    private const int MaximumEntries = 8192;

    // Both supported and unknown variants start with a frame length, ID, format, timestamp, and tag.
    private const int MinimumEncodedEntrySize = 18;

    public static RdfGraphicsLibrary Parse(RdfCatalogFile file)
    {
        var library = file.RequireRoot(LibraryCatalogId);
        if (file.Roots.Count != 1)
            throw new InvalidDataException(
                "The RDF graphics file contains unexpected root catalogs."
            );

        var images = library.RequireChild(ImageCatalogId);
        if (library.Children.Count != 1)
            throw new InvalidDataException(
                "The RDF graphics library contains unexpected catalogs."
            );

        var reader = images.PayloadReader();
        if (reader.ReadUInt32() != ImageLayoutMarker)
            throw new InvalidDataException("The RDF image catalog layout is unsupported.");

        var count = reader.ReadCount(MaximumEntries, MinimumEncodedEntrySize);
        var entries = new List<RdfGraphicPayload>(count);
        var seenIds = new HashSet<int>();
        for (var index = 0; index < count; index++)
        {
            var entry = reader.ReadFrame();
            var id = entry.ReadInt32();
            if (id <= 0)
                throw new InvalidDataException("The RDF image entry has an invalid element ID.");
            if (!seenIds.Add(id))
                throw new InvalidDataException($"RDF image ID {id} appears more than once.");

            var format = entry.ReadUInt32();
            entry.Skip(sizeof(ulong)); // Entry timestamp.
            if (entry.ReadByte() != ImagePayloadTag)
            {
                entries.Add(
                    new(id, format, ReadOnlyMemory<byte>.Empty, HasSupportedPayload: false)
                );
                continue;
            }
            var payload = entry.ReadBytes(entry.ReadLength());
            entry.RequireEnd();
            entries.Add(new(id, format, payload));
        }
        reader.RequireEnd();
        return new(library.Key.InstanceId, images.Key.InstanceId, entries);
    }
}
