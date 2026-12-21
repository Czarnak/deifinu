namespace Deifinu.Rdf;

internal readonly record struct RdfCompiledId(
    byte Flags,
    uint? SystemId,
    uint? ObjectId,
    uint? ElementId,
    uint? DetailId
);

internal readonly record struct RdfCompiledValue(byte Type, RdfFaceplateValue? Value);

internal static class RdfCompiledScreenValues
{
    internal static RdfCompiledValue ReadValue(RdfBinaryReader reader) =>
        ReadValue(reader, reader.ReadByte());

    internal static RdfCompiledValue ReadValue(RdfBinaryReader reader, byte type) =>
        new(type, type switch
        {
            1 => new RdfFaceplateValue.Boolean(ReadBoolean(reader)),
            3 => new RdfFaceplateValue.Integer(unchecked((short)reader.ReadUInt16())),
            4 => new RdfFaceplateValue.Integer(reader.ReadInt32()),
            6 => new RdfFaceplateValue.Integer(reader.ReadByte()),
            7 => new RdfFaceplateValue.Integer(reader.ReadUInt16()),
            8 => new RdfFaceplateValue.Integer(reader.ReadUInt32()),
            10 => new RdfFaceplateValue.Number(reader.ReadSingle()),
            11 => new RdfFaceplateValue.Number(reader.ReadDouble()),
            14 => new RdfFaceplateValue.Text(reader.ReadString()),
            26 => new RdfFaceplateValue.Reference(ReadId(reader)),
            36 => ReadArray(reader, sizeof(int), () => new RdfFaceplateValue.Integer(reader.ReadInt32())),
            40 => ReadArray(reader, sizeof(uint), () => new RdfFaceplateValue.Integer(reader.ReadUInt32())),
            59 => ReadArray(reader, 2, () => new RdfFaceplateValue.Reference(ReadReference(reader))),
            _ => throw new InvalidDataException($"Unsupported compiled screen value type {type}."),
        });

    internal static bool ReadBoolean(RdfBinaryReader reader) => reader.ReadByte() switch
    {
        0 => false,
        1 => true,
        _ => throw new InvalidDataException("A compiled screen Boolean has an unsupported value."),
    };

    internal static RdfCompiledId ReadId(RdfBinaryReader reader)
    {
        var flags = reader.ReadByte();
        if (flags > 15)
        {
            throw new InvalidDataException("Unsupported compiled screen identifier flags.");
        }

        return new(
            flags,
            (flags & 1) != 0 ? reader.ReadUInt32() : null,
            (flags & 2) != 0 ? reader.ReadUInt32() : null,
            (flags & 4) != 0 ? reader.ReadUInt32() : null,
            (flags & 8) != 0 ? reader.ReadUInt32() : null
        );
    }

    internal static RdfCompiledId ReadReference(RdfBinaryReader reader)
    {
        if (reader.ReadByte() != 1)
        {
            throw new InvalidDataException("Unsupported compiled screen reference type.");
        }
        return ReadId(reader);
    }

    internal static string? ReadOptionalName(RdfBinaryReader reader) => reader.ReadByte() switch
    {
        0 => null,
        1 => reader.ReadString(),
        _ => throw new InvalidDataException("Unsupported compiled screen optional name flags."),
    };

    internal static RdfBinaryReader ReadSizedRecord(RdfBinaryReader reader)
    {
        var size = reader.ReadUInt32();
        if (size <= sizeof(uint) || size - sizeof(uint) > reader.Remaining)
        {
            throw new InvalidDataException("A compiled screen record extends outside its catalog.");
        }
        return reader.ReadSlice((int)size - sizeof(uint));
    }

    private static RdfFaceplateValue.Array ReadArray(
        RdfBinaryReader reader,
        int elementSize,
        Func<RdfFaceplateValue> readElement
    )
    {
        var count = reader.ReadCount(RdfReadBudget.MaxTableEntries, elementSize);
        var values = new RdfFaceplateValue[count];
        for (var index = 0; index < count; index++)
        {
            values[index] = readElement();
        }
        return new(System.Array.AsReadOnly(values));
    }
}
