namespace Deifinu.Rdf;

internal readonly record struct RdfCatalogKey(uint CatalogId, uint InstanceId);

internal sealed class RdfCatalogFile
{
    private const int FileHeaderSize = 37;
    private const int EntrySize = 12;
    private const int MaxDirectoryEntries = 4096;
    private static readonly IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> NoChildren =
        new Dictionary<RdfCatalogKey, RdfCatalogRecord>();

    private RdfCatalogFile(IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> roots) => Roots = roots;

    internal IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> Roots { get; }

    internal RdfCatalogRecord RequireRoot(uint catalogId) =>
        RdfCatalogRecord.RequireUnique(Roots, catalogId);

    internal static async Task<RdfCatalogFile> ReadAsync(string path, RdfReadBudget budget) =>
        Parse(await budget.ReadFileAsync(path).ConfigureAwait(false), budget);

    internal static RdfCatalogFile Parse(ReadOnlyMemory<byte> data, RdfReadBudget budget) =>
        Parse(data, budget, mainDirectory: false);

    internal static RdfCatalogRecord ParseMainIdentity(ReadOnlyMemory<byte> data, RdfReadBudget budget) =>
        Parse(data, budget, mainDirectory: true).RequireRoot(1);

    private static RdfCatalogFile Parse(ReadOnlyMemory<byte> data, RdfReadBudget budget, bool mainDirectory)
    {
        var header = new RdfBinaryReader(data, budget);
        if (!header.ReadBytes(4).Span.SequenceEqual("RDF\0"u8))
            throw new InvalidDataException("RDF file signature is invalid.");

        ReadOnlySpan<byte> supportedVersion = [0x15, 0, 0x02, 0x01, 0x0a, 0x09, 0, 0, 0];
        if (!header.ReadBytes(supportedVersion.Length).Span.SequenceEqual(supportedVersion))
            throw new InvalidDataException("RDF file uses an unsupported container layout.");

        // Byte 13 varies between saved builds. The remaining fields identify the observed envelope.
        header.Skip(1);
        if (header.ReadBytes(3).Span.IndexOfAnyExcept((byte)0) >= 0
            || header.ReadUInt32() != 35)
            throw new InvalidDataException("RDF file uses an unsupported directory layout.");

        var directoryLayoutOffset = header.Position;
        var directoryLayout = header.ReadUInt32();
        var declaredContentLength = header.ReadUInt32();
        if (directoryLayout >> 16 != (mainDirectory ? 0x0103u : 0x0101u) || header.ReadUInt64() != 0)
            throw new InvalidDataException("RDF file uses an unsupported directory layout.");
        if (declaredContentLength > data.Length - FileHeaderSize)
            throw new InvalidDataException("RDF content length exceeds the file bounds.");
        var recordStart = data.Length - (int)declaredContentLength;
        if ((directoryLayout & 0xffff) != recordStart - directoryLayoutOffset)
            throw new InvalidDataException("RDF directory bounds disagree with the declared layout.");

        var remainingEntries = RdfReadBudget.MaxTableEntries;
        var records = ReadDirectory(
            data, FileHeaderSize, data.Length, recordStart, budget,
            parentCatalogId: null, ref remainingEntries, mainDirectory
        );
        return new(records);
    }

    private static IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> ReadDirectory(
        ReadOnlyMemory<byte> data,
        int directoryOffset,
        int end,
        int declaredRecordStart,
        RdfReadBudget budget,
        uint? parentCatalogId,
        ref int remainingEntries,
        bool mainDirectory = false
    )
    {
        var depth = parentCatalogId.HasValue ? 1 : 0;
        var directory = new RdfBinaryReader(data[directoryOffset..end], budget, depth);
        var count = directory.ReadCount(Math.Min(MaxDirectoryEntries, remainingEntries), EntrySize);
        if (count == 0)
            throw new InvalidDataException("RDF directory is empty.");
        remainingEntries -= count;
        var entries = directory.ReadSlice(count * EntrySize);
        if (mainDirectory)
        {
            // main.rdf follows the root offsets with fixed-width external references.
            const int referenceSize = 10;
            var references = directory.ReadCount(Math.Min(MaxDirectoryEntries, remainingEntries), referenceSize);
            remainingEntries -= references;
            directory.Skip(references * referenceSize);
        }
        var firstRecord = directoryOffset + directory.Position;
        if (declaredRecordStart != firstRecord)
            throw new InvalidDataException("RDF directory bounds disagree with the declared header length.");
        var (key, offset) = ReadEntry(entries);
        if (offset != firstRecord)
            throw new InvalidDataException("RDF first record does not immediately follow its directory.");
        var records = new Dictionary<RdfCatalogKey, RdfCatalogRecord>(count);

        for (var index = 0; index < count; index++)
        {
            var (nextKey, nextOffset) = index + 1 == count
                ? (default, (uint)end)
                : ReadEntry(entries);
            if (nextOffset > end || nextOffset < offset || nextOffset - offset < RdfCatalogRecord.PrefixSize)
                throw new InvalidDataException("RDF record offsets overlap or exceed their containing directory.");
            if (records.ContainsKey(key))
                throw new InvalidDataException("RDF directory has a duplicate catalog and instance key.");

            var raw = data[(int)offset..(int)nextOffset];
            var reader = new RdfBinaryReader(raw, budget, depth);
            var layout = reader.ReadUInt32();
            var recordHeaderSize = (int)(layout & 0xffff);
            var payloadLength = reader.ReadUInt32();
            var actualKey = new RdfCatalogKey(reader.ReadUInt32(), reader.ReadUInt32());
            if (actualKey != key || recordHeaderSize < RdfCatalogRecord.PrefixSize
                || recordHeaderSize > raw.Length || payloadLength != raw.Length - recordHeaderSize)
                throw new InvalidDataException("RDF record header disagrees with its directory bounds or key.");

            // Other main-directory roots are bounded descriptors, not embedded resources.
            // They are never exposed by ParseMainIdentity or traversed as child directories.
            var supported = mainDirectory
                ? key is { CatalogId: 1, InstanceId: 0 } && layout == 0x03000010
                : IsSupportedLayout(key.CatalogId, layout, parentCatalogId);
            if (!mainDirectory && !supported && parentCatalogId is null)
                throw new InvalidDataException($"RDF root catalog {key.CatalogId} uses an unsupported layout.");

            var children = NoChildren;
            if (!mainDirectory && parentCatalogId is null && key.CatalogId is 273 or 512)
            {
                children = ReadDirectory(
                    data, (int)offset + RdfCatalogRecord.PrefixSize, (int)nextOffset,
                    (int)offset + recordHeaderSize, budget, key.CatalogId, ref remainingEntries
                );
            }

            records.Add(key, new(key, raw, children, supported, budget, depth));
            (key, offset) = (nextKey, nextOffset);
        }

        return records;
    }

    private static (RdfCatalogKey Key, uint Offset) ReadEntry(RdfBinaryReader entries) =>
        (new(entries.ReadUInt32(), entries.ReadUInt32()), entries.ReadUInt32());

    private static bool IsSupportedLayout(uint catalogId, uint layout, uint? parentCatalogId) =>
        (parentCatalogId, catalogId) switch
        {
            (null, 26) => layout == 0x0418001d,
            (null, 27 or 29) => layout == 0x0318001d,
            (null, 273 or 512) => layout >> 16 == 0x0101,
            (null, 321) => layout == 0x02000010,
            (null, 322) => layout == 0x01000010,
            (null, 514 or 521) => layout == 0x02180014,
            (273, 274 or 288) => layout == 0x06000010,
            (273, 275) => layout == 0x0b000010,
            (273, 276) => layout == 0x03000010,
            (273, 277) => layout == 0x01000010,
            (273, 293) => layout == 0x04000010,
            (273, 336) => layout == 0x02000010,
            (512, 517) => layout == 0x03180014,
            (512, 513 or 520) => layout == 0x02180014,
            _ => false,
        };
}

internal sealed class RdfCatalogRecord(
    RdfCatalogKey key,
    ReadOnlyMemory<byte> recordBytes,
    IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> children,
    bool layoutSupported,
    RdfReadBudget budget,
    int depth
)
{
    internal const int PrefixSize = 16;

    internal RdfCatalogKey Key { get; } = key;
    internal ReadOnlyMemory<byte> RecordBytes { get; } = recordBytes;
    internal ReadOnlyMemory<byte> Payload => RecordBytes[PrefixSize..];
    internal IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> Children { get; } = children;
    internal bool LayoutSupported { get; } = layoutSupported;

    internal RdfBinaryReader PayloadReader()
    {
        if (!LayoutSupported)
            throw new InvalidDataException($"RDF catalog {Key.CatalogId} uses an unsupported layout.");
        return new(Payload, budget, depth);
    }

    internal RdfCatalogRecord RequireChild(uint catalogId) => RequireUnique(Children, catalogId);

    internal static RdfCatalogRecord RequireUnique(
        IReadOnlyDictionary<RdfCatalogKey, RdfCatalogRecord> records,
        uint catalogId
    )
    {
        RdfCatalogRecord? found = null;
        foreach (var record in records.Values)
        {
            if (record.Key.CatalogId != catalogId)
                continue;
            if (found is not null)
                throw new InvalidDataException($"RDF catalog {catalogId} has multiple instances.");
            found = record;
        }

        if (found is null)
            throw new InvalidDataException($"RDF catalog {catalogId} is missing.");
        if (!found.LayoutSupported)
            throw new InvalidDataException($"RDF catalog {catalogId} uses an unsupported layout.");
        return found;
    }
}
