using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfBinaryReaderTests
{
    [Fact]
    public void ReadsLittleEndianValuesAndStrictUtf8WithinAFrame()
    {
        var reader = Reader([0x34, 0x12, 0x78, 0x56, 0x34, 0x12, 3, 2, 0xc3, 0xb3]);
        Assert.Equal(0x1234, reader.ReadUInt16());
        Assert.Equal(0x12345678u, reader.ReadUInt32());
        var frame = reader.ReadFrame();
        Assert.Equal("ó", frame.ReadString());
        frame.RequireEnd();
        reader.RequireEnd();
    }

    [Theory]
    [InlineData(new byte[] { 0x80 })]
    [InlineData(new byte[] { 0xff, 0xff, 0xff, 0xff, 0x10 })]
    [InlineData(new byte[] { 0x80, 0x80, 0x80, 0x80, 0x80, 0 })]
    [InlineData(new byte[] { 0x81, 0 })]
    public void RejectsIncompleteOverflowingAndOverlongVarints(byte[] value)
    {
        Assert.Throws<InvalidDataException>(() => Reader(value).ReadVarUInt32());
    }

    [Fact]
    public void RejectsCountsLargerThanTheLimitOrAvailableBytes()
    {
        Assert.Throws<InvalidDataException>(() => Reader([255, 255, 255, 255]).ReadCount(10));
        Assert.Throws<InvalidDataException>(() => Reader([2, 0, 0, 0, 1]).ReadCount(10, 2));
    }

    [Fact]
    public void RejectsOversizedTruncatedAndInvalidValues()
    {
        Assert.Throws<InvalidDataException>(() => Reader([0, 0, 0]).ReadUInt32());
        Assert.Throws<InvalidDataException>(() => Reader([128, 128, 128, 128, 8]).ReadLength());
        Assert.Throws<InvalidDataException>(() => Reader([2, 0]).ReadFrame());
        Assert.Throws<InvalidDataException>(() => Reader([2, 0xc3, 0x28]).ReadString());
        Assert.Throws<InvalidDataException>(() => Reader([0]).ReadBytes(int.MaxValue));
        Assert.Throws<InvalidDataException>(() => Reader([0]).Skip(-1));
        Assert.Throws<InvalidDataException>(() => Reader([0]).RequireEnd());
    }

    [Fact]
    public void AllowsTheLargestUnsignedVarintButRejectsItAsALength()
    {
        byte[] value = [255, 255, 255, 255, 15];
        Assert.Equal(uint.MaxValue, Reader(value).ReadVarUInt32());
        Assert.Throws<InvalidDataException>(() => Reader(value).ReadLength());
    }

    [Fact]
    public async Task HonorsCancellationBeforeReadingMemoryOrAFile()
    {
        var budget = new RdfReadBudget(new CancellationToken(canceled: true));
        var reader = new RdfBinaryReader(new byte[] { 0 }, budget);
        Assert.Throws<OperationCanceledException>(() => reader.ReadByte());
        await Assert.ThrowsAsync<OperationCanceledException>(() => budget.ReadFileAsync("unused"));
    }

    [Fact]
    public void RejectsNestedFramesBeyondTheDepthBudget()
    {
        var reader = Reader([8, 7, 6, 5, 4, 3, 2, 1, 0]);
        for (var index = 0; index < RdfReadBudget.MaxDepth; index++)
            reader = reader.ReadFrame();
        Assert.Throws<InvalidDataException>(() => reader.ReadFrame());
    }

    private static RdfBinaryReader Reader(byte[] bytes) => new(bytes, new(CancellationToken.None));
}
