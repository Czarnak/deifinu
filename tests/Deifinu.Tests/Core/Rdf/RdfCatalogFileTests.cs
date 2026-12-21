using System.Buffers.Binary;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfCatalogFileTests
{
    private const int RootOffset = 53;
    private const int ChildIndexOffset = RootOffset + 20;
    private const int EntrySize = 12;

    [Fact]
    public void IndexesChildrenByBothKeysAfterPhysicalReordering()
    {
        var first = (new RdfCatalogKey(274, 1), 0x06000010u, 32u);
        var second = (new RdfCatalogKey(275, 0), 0x0b000010u, 18u);
        var before = Parse(Screen(first, second)).RequireRoot(273);
        var after = Parse(Screen(second, first)).RequireRoot(273);

        Assert.Equal(2, before.Children.Count);
        Assert.Equal(before.Children.Count, after.Children.Count);
        foreach (var (key, record) in before.Children)
            Assert.Equal(record.RecordBytes.ToArray(), after.Children[key].RecordBytes.ToArray());
        Assert.Equal(first.Item3, after.RequireChild(274).PayloadReader().ReadUInt32());
    }

    [Fact]
    public void RejectsDuplicateKeysAndRequiresUnambiguousCatalogSelection()
    {
        var first = (new RdfCatalogKey(274, 1), 0x06000010u, 32u);
        Assert.Throws<InvalidDataException>(() => Parse(Screen(first, first)));
        var otherInstance = (new RdfCatalogKey(274, 2), 0x06000010u, 48u);
        var record = Parse(Screen(first, otherInstance)).RequireRoot(273);

        Assert.Equal(2, record.Children.Count);
        Assert.Throws<InvalidDataException>(() => record.RequireChild(274));
    }

    [Fact]
    public void RejectsAnUnknownRootButPreservesABoundedUnknownChild()
    {
        var known = (new RdfCatalogKey(274, 1), 0x06000010u, 32u);
        var unknown = (new RdfCatalogKey(9000, 0), 0x07000010u, 120u);
        var bytes = Screen(known, unknown);
        var root = Parse(bytes).RequireRoot(273);

        Assert.False(root.Children[unknown.Item1].LayoutSupported);
        Assert.Throws<InvalidDataException>(() => root.RequireChild(unknown.Item1.CatalogId));
        Assert.Equal(32u, root.RequireChild(274).PayloadReader().ReadUInt32());

        Write(bytes, 41, 9000);
        Write(bytes, RootOffset + 8, 9000);
        Assert.Throws<InvalidDataException>(() => Parse(bytes));
    }

    [Fact]
    public void RejectsUnsupportedVersionsForRequestedChildren()
    {
        var changed = (new RdfCatalogKey(274, 1), 0x07000010u, 32u);
        var root = Parse(Screen(changed)).RequireRoot(273);
        Assert.False(root.Children[changed.Item1].LayoutSupported);
        Assert.Throws<InvalidDataException>(() => root.RequireChild(274));
        Assert.Throws<InvalidDataException>(() => root.Children[changed.Item1].PayloadReader());
    }

    [Fact]
    public void RejectsOverlapAndOffsetsOutsideTheParent()
    {
        var first = (new RdfCatalogKey(274, 1), 0x06000010u, 32u);
        var second = (new RdfCatalogKey(275, 0), 0x0b000010u, 18u);
        var bytes = Screen(first, second);
        var secondOffset = ChildIndexOffset + EntrySize + 8;
        Write(bytes, secondOffset, (uint)(ChildIndexOffset + EntrySize * 2 + 4));
        Assert.Throws<InvalidDataException>(() => Parse(bytes));
        Write(bytes, secondOffset, uint.MaxValue);
        Assert.Throws<InvalidDataException>(() => Parse(bytes));
    }

    [Fact]
    public void RejectsUnexpectedGapsTruncationAndTrailingBytes()
    {
        var bytes = Screen((new(274, 1), 0x06000010u, 32u));
        Assert.Throws<InvalidDataException>(() => Parse(bytes[..^1]));
        Assert.Throws<InvalidDataException>(() => Parse([.. bytes, 0]));
        Write(bytes, ChildIndexOffset + 8, ChildIndexOffset + EntrySize + 1);
        Assert.Throws<InvalidDataException>(() => Parse(bytes));
    }

    [Fact]
    public void RejectsAnIndexAndRecordHeaderWithDifferentKeys()
    {
        var bytes = Screen((new(274, 1), 0x06000010u, 32u));
        Write(bytes, ChildIndexOffset, 275);
        Assert.Throws<InvalidDataException>(() => Parse(bytes));
    }

    [Fact]
    public void RejectsAnEnvelopeDirectoryLengthThatDisagreesWithItsBoundaries()
    {
        var bytes = Screen((new(274, 1), 0x06000010u, 32u));
        Write(bytes, 21, 0x01010038u);
        Assert.Throws<InvalidDataException>(() => Parse(bytes));
    }

    [Fact]
    public void RejectsACompiledFaceplateWhoseRootInstanceDisagreesWithItsIdentification()
    {
        var file = Parse(Screen((new(274, 1), 0x06000010u, 32u)));
        var exception = Assert.Throws<InvalidDataException>(() =>
            RdfCompiledScreenReader.Read(file, "Fixture", "1.0", CancellationToken.None, expectedObjectId: 100));
        Assert.Contains("instance ID", exception.Message, StringComparison.Ordinal);
    }

    private static RdfCatalogFile Parse(byte[] bytes) => RdfCatalogFile.Parse(bytes, new(CancellationToken.None));

    private static byte[] Screen(params (RdfCatalogKey Key, uint Layout, uint Value)[] children)
    {
        var firstChild = ChildIndexOffset + children.Length * EntrySize;
        const int childSize = 20;
        var bytes = new byte[firstChild + children.Length * childSize];
        byte[] fileHeader =
        [
            0x52, 0x44, 0x46, 0, 0x15, 0, 2, 1, 0x0a, 9, 0, 0, 0, 3, 0, 0, 0,
            0x23, 0, 0, 0, 0x20, 0, 1, 1,
        ];
        fileHeader.CopyTo(bytes, 0);
        Write(bytes, 25, (uint)(bytes.Length - RootOffset));
        Write(bytes, 37, 1);
        Write(bytes, 41, 273);
        Write(bytes, 45, 99);
        Write(bytes, 49, RootOffset);
        Write(bytes, RootOffset, 0x01010000u | (uint)(firstChild - RootOffset));
        Write(bytes, RootOffset + 4, (uint)(bytes.Length - firstChild));
        Write(bytes, RootOffset + 8, 273);
        Write(bytes, RootOffset + 12, 99);
        Write(bytes, RootOffset + 16, (uint)children.Length);
        for (var index = 0; index < children.Length; index++)
        {
            var (key, layout, value) = children[index];
            var entry = ChildIndexOffset + index * EntrySize;
            var child = firstChild + index * childSize;
            Write(bytes, entry, key.CatalogId);
            Write(bytes, entry + 4, key.InstanceId);
            Write(bytes, entry + 8, (uint)child);
            Write(bytes, child, layout);
            Write(bytes, child + 4, 4);
            Write(bytes, child + 8, key.CatalogId);
            Write(bytes, child + 12, key.InstanceId);
            Write(bytes, child + 16, value);
        }

        return bytes;
    }

    private static void Write(byte[] data, int offset, uint value) =>
        BinaryPrimitives.WriteUInt32LittleEndian(data.AsSpan(offset), value);
}
