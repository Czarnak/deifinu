using System.Buffers.Binary;
using System.Text;

namespace Deifinu.Rdf;

internal sealed class RdfBinaryReader
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private readonly ReadOnlyMemory<byte> data;
    private readonly RdfReadBudget budget;
    private readonly int depth;

    internal RdfBinaryReader(ReadOnlyMemory<byte> data, RdfReadBudget budget, int depth = 0)
    {
        RdfReadBudget.CheckDepth(depth);
        RdfReadBudget.CheckFileSize(data.Length);
        this.data = data;
        this.budget = budget;
        this.depth = depth;
    }

    internal int Position { get; private set; }
    internal int Remaining => data.Length - Position;

    internal byte ReadByte() => ReadBytes(1).Span[0];
    internal ushort ReadUInt16() => BinaryPrimitives.ReadUInt16LittleEndian(ReadBytes(sizeof(ushort)).Span);
    internal uint ReadUInt32() => BinaryPrimitives.ReadUInt32LittleEndian(ReadBytes(sizeof(uint)).Span);
    internal int ReadInt32() => BinaryPrimitives.ReadInt32LittleEndian(ReadBytes(sizeof(int)).Span);
    internal ulong ReadUInt64() => BinaryPrimitives.ReadUInt64LittleEndian(ReadBytes(sizeof(ulong)).Span);
    internal long ReadInt64() => BinaryPrimitives.ReadInt64LittleEndian(ReadBytes(sizeof(long)).Span);
    internal float ReadSingle() => BinaryPrimitives.ReadSingleLittleEndian(ReadBytes(sizeof(float)).Span);
    internal double ReadDouble() => BinaryPrimitives.ReadDoubleLittleEndian(ReadBytes(sizeof(double)).Span);

    internal uint ReadVarUInt32()
    {
        var value = 0u;
        for (var shift = 0; shift <= 28; shift += 7)
        {
            var group = ReadByte();
            if (shift == 28 && group > 0x0f)
                throw new InvalidDataException("RDF variable-length integer overflows 32 bits.");

            value |= (uint)(group & 0x7f) << shift;
            if ((group & 0x80) == 0)
            {
                if (shift > 0 && group == 0)
                    throw new InvalidDataException("RDF variable-length integer has an overlong encoding.");
                return value;
            }
        }

        throw new InvalidDataException("RDF variable-length integer is incomplete.");
    }

    internal int ReadLength()
    {
        var length = ReadVarUInt32();
        if (length > RdfReadBudget.MaxFileBytes)
            throw new InvalidDataException("RDF frame length exceeds the permitted size.");
        return (int)length;
    }

    internal int ReadCount(int maxCount, int minimumRecordSize = 1)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(maxCount);
        ArgumentOutOfRangeException.ThrowIfLessThan(minimumRecordSize, 1);
        var count = ReadUInt32();
        var limit = Math.Min(maxCount, RdfReadBudget.MaxTableEntries);
        if (count > limit || count > Remaining / minimumRecordSize)
            throw new InvalidDataException("RDF record count exceeds the table limit or the available bytes.");
        return (int)count;
    }

    internal string ReadString()
    {
        var length = ReadLength();
        if (length > RdfReadBudget.MaxStringBytes)
            throw new InvalidDataException("RDF UTF-8 string exceeds the permitted size.");
        var bytes = ReadBytes(length);
        try
        {
            return StrictUtf8.GetString(bytes.Span);
        }
        catch (DecoderFallbackException ex)
        {
            throw new InvalidDataException("RDF string contains invalid UTF-8.", ex);
        }
    }

    internal ReadOnlyMemory<byte> ReadBytes(int length)
    {
        budget.Check();
        if ((uint)length > (uint)Remaining)
            throw new InvalidDataException("RDF field extends beyond its containing record.");
        var bytes = data.Slice(Position, length);
        Position += length;
        return bytes;
    }

    internal RdfBinaryReader ReadSlice(int length) => new(ReadBytes(length), budget, depth + 1);
    internal RdfBinaryReader ReadFrame() => ReadSlice(ReadLength());
    internal void Skip(int length) => ReadBytes(length);

    internal void RequireEnd()
    {
        budget.Check();
        if (Remaining != 0)
            throw new InvalidDataException("RDF record has unexpected trailing bytes.");
    }
}
