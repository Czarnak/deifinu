using System.Security.Cryptography;
using Deifinu.Core.Graphics;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfGraphicsLibraryTests
{
    [Fact]
    public void ReadsGraphicsByCollectionLocaleAndElement()
    {
        var svg = "<svg width=\"4\" height=\"6\"/>"u8.ToArray();
        var library = Parse(
            Fixture(localeId: 127, entries: [(9, 6, svg), (3, 5, [1, 2, 3]), (11, 99, [42])])
        );

        Assert.Equal(42u, library.CollectionId);
        Assert.Equal(127u, library.LocaleId);
        Assert.Equal([9, 3, 11], library.Entries.Select(entry => entry.Id));
        Assert.Equal([6u, 5u, 99u], library.Entries.Select(entry => entry.FormatCode));
        Assert.Equal(svg, library.Entries[0].Bytes.ToArray());
        Assert.Equal(new byte[] { 1, 2, 3 }, library.Entries[1].Bytes.ToArray());
        Assert.Equal(new byte[] { 42 }, library.Entries[2].Bytes.ToArray());
    }

    [Fact]
    public void ReadsAnEmptyLocaleLibrary()
    {
        var library = Parse(Fixture(localeId: 1033, entries: []));

        Assert.Equal(1033u, library.LocaleId);
        Assert.Empty(library.Entries);
    }

    [Fact]
    public void RejectsDuplicateImageIds()
    {
        var error = Assert.Throws<InvalidDataException>(() =>
            Parse(Fixture(127, [(7, 5, [1]), (7, 6, [2])]))
        );

        Assert.Contains("more than once", error.Message);
    }

    [Fact]
    public void RejectsMalformedImageRecordBoundaries()
    {
        var truncated = Fixture(127, [(8, 6, [1, 2])], declaredImageSize: 3);
        var extra = Fixture(127, [(8, 6, [1, 2])], declaredImageSize: 1);

        Assert.Throws<InvalidDataException>(() => Parse(truncated));
        Assert.Throws<InvalidDataException>(() => Parse(extra));
    }

    [Fact]
    public void RejectsUnknownCatalogLayout()
    {
        var unknownLayout = Fixture(127, [], imageLayout: 1);

        Assert.Throws<InvalidDataException>(() => Parse(unknownLayout));
    }

    [Fact]
    public void KeepsTheIdOfAnUnsupportedFramedImagePayload()
    {
        var fixture = Fixture(127, [(8, 6, [1])], payloadTag: 0);
        var entry = Assert.Single(Parse(fixture).Entries);

        Assert.Equal(8, entry.Id);
        Assert.False(entry.HasSupportedPayload);
        Assert.Empty(entry.Bytes.ToArray());
    }

    [Fact]
    public void ObservesCancellationBeforeReadingTheImageCatalog()
    {
        using var cancellation = new CancellationTokenSource();
        var file = RdfCatalogFile.Parse(
            Fixture(127, [(8, 6, [1])]),
            new RdfReadBudget(cancellation.Token)
        );
        cancellation.Cancel();

        Assert.ThrowsAny<OperationCanceledException>(() => RdfGraphicsLibrary.Parse(file));
    }

    [Fact]
    public void ValidatesNativeAssetSizesFormatsAndExactBytes()
    {
        var svg =
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"6\"/>"u8.ToArray();
        var valid = ImageLibraryDecoder.ValidateGraphic(9, "svg", svg, svg.Length, default, true);

        Assert.Equal(4, valid.Width);
        Assert.Equal(6, valid.Height);
        Assert.Equal(svg, valid.Data);
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(svg)), valid.Sha256);
        Assert.Throws<InvalidDataException>(() =>
            ImageLibraryDecoder.ValidateGraphic(9, "png", svg, svg.Length, default, false)
        );
        Assert.Throws<InvalidDataException>(() =>
            ImageLibraryDecoder.ValidateGraphic(9, "svg", svg, svg.Length - 1, default, true)
        );
    }

    private static RdfGraphicsLibrary Parse(byte[] fixture) =>
        RdfGraphicsLibrary.Parse(RdfCatalogFile.Parse(fixture, new RdfReadBudget(default)));

    private static byte[] Fixture(
        uint localeId,
        (int Id, uint Format, byte[] Payload)[] entries,
        int? declaredImageSize = null,
        uint imageLayout = 0x00086b03,
        byte payloadTag = 0x15
    )
    {
        using var imageRecords = new MemoryStream();
        using var recordWriter = new BinaryWriter(imageRecords);
        foreach (var (id, format, payload) in entries)
        {
            using var entry = new MemoryStream();
            using var entryWriter = new BinaryWriter(entry);
            entryWriter.Write(id);
            entryWriter.Write(format);
            entryWriter.Write(0UL);
            entryWriter.Write(payloadTag);
            entryWriter.Write7BitEncodedInt(declaredImageSize ?? payload.Length);
            entryWriter.Write(payload);
            recordWriter.Write7BitEncodedInt((int)entry.Length);
            entry.WriteTo(imageRecords);
        }

        const uint rootOffset = 53;
        const uint imageOffset = 85;
        const uint collectionId = 42;
        using var file = new MemoryStream();
        using var writer = new BinaryWriter(file);
        writer.Write("RDF\0"u8);
        writer.Write(0x01020015u);
        writer.Write(0x0000090au);
        writer.Write((byte)0);
        writer.Write(3u);
        writer.Write(35u);
        WriteHeader(0x01010020u, 56, 0, 0);
        WriteDirectory(512, collectionId, rootOffset);
        WriteHeader(0x01010020u, 24, 512, collectionId);
        WriteDirectory(517, localeId, imageOffset);
        WriteHeader(0x03180014u, 4, 517, localeId);
        writer.Write(imageLayout);
        writer.Write(entries.Length);
        imageRecords.WriteTo(file);
        return file.ToArray();

        void WriteDirectory(uint catalogId, uint instanceId, uint offset)
        {
            writer.Write(1u);
            writer.Write(catalogId);
            writer.Write(instanceId);
            writer.Write(offset);
        }

        void WriteHeader(uint layout, uint baseSize, uint catalogId, uint instanceId)
        {
            writer.Write(layout);
            writer.Write(baseSize + (uint)imageRecords.Length);
            writer.Write(catalogId);
            writer.Write(instanceId);
        }
    }
}
