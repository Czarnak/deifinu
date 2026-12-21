namespace Deifinu.Rdf;

internal sealed record RdfFaceplateDynamics(
    IReadOnlyList<RdfDynamicBinding> Bindings,
    IReadOnlyDictionary<uint, RdfValueConverter> Converters
)
{
    private const int MaximumRecords = 65_536;
    private const int MaximumChildren = 4_096;

    internal static RdfFaceplateDynamics Read(RdfCatalogRecord root) =>
        new(
            ReadBindings(root.RequireChild(275).PayloadReader()),
            ReadConverters(root.RequireChild(293).PayloadReader())
        );

    internal static IReadOnlyList<RdfDynamicBinding> ReadBindings(RdfBinaryReader reader)
    {
        var count = reader.ReadCount(MaximumRecords, 11);
        var bindings = new RdfDynamicBinding[count];
        for (var index = 0; index < count; index++)
        {
            var element = reader.ReadUInt32();
            var property = reader.ReadUInt32();
            var name = RdfCompiledScreenValues.ReadOptionalName(reader);
            var kind = reader.ReadByte();
            RdfDynamicSource source = kind switch
            {
                1 => new RdfDynamicSource.Tag(
                    RdfCompiledScreenValues.ReadReference(reader),
                    RdfCompiledScreenValues.ReadBoolean(reader),
                    RdfCompiledScreenValues.ReadBoolean(reader),
                    reader.ReadByte()
                ),
                2 => ReadScript(reader),
                3 => new RdfDynamicSource.ResourceList(
                    RdfCompiledScreenValues.ReadId(reader),
                    RdfCompiledScreenValues.ReadId(reader)
                ),
                4 => new RdfDynamicSource.PropertyLink(
                    reader.ReadUInt32(),
                    reader.ReadUInt32(),
                    RdfCompiledScreenValues.ReadOptionalName(reader)
                ),
                6 => new RdfDynamicSource.Flashing(
                    RdfCompiledScreenValues.ReadValue(reader),
                    RdfCompiledScreenValues.ReadValue(reader),
                    reader.ReadByte(),
                    reader.ReadByte()
                ),
                7 => new RdfDynamicSource.Expression(ReadExpressionTags(reader)),
                _ => throw new InvalidDataException($"Unsupported RDF binding kind {kind}."),
            };
            bindings[index] = new(
                element, property, name, source, RdfCompiledScreenValues.ReadId(reader)
            );
        }
        reader.RequireEnd();
        return Array.AsReadOnly(bindings);
    }

    internal static IReadOnlyDictionary<uint, RdfValueConverter> ReadConverters(RdfBinaryReader reader)
    {
        var count = reader.ReadCount(MaximumRecords, 11);
        var converters = new Dictionary<uint, RdfValueConverter>(count);
        for (var index = 0; index < count; index++)
        {
            var id = reader.ReadUInt32();
            var kind = reader.ReadByte();
            var fallback = RdfCompiledScreenValues.ReadValue(reader);
            var rowCount = reader.ReadCount(MaximumChildren, 5);
            var rows = new RdfValueConverterRow[rowCount];
            for (var rowIndex = 0; rowIndex < rowCount; rowIndex++)
                rows[rowIndex] = ReadConverterRow(RdfCompiledScreenValues.ReadSizedRecord(reader));

            var expression = reader.ReadString();
            if (id == 0 || !converters.TryAdd(id, new(kind, fallback, Array.AsReadOnly(rows), expression)))
                throw new InvalidDataException($"Invalid or duplicate RDF converter ID {id}.");
        }
        reader.RequireEnd();
        return converters;
    }

    private static RdfValueConverterRow ReadConverterRow(RdfBinaryReader row)
    {
        var kind = row.ReadByte();
        // The size prefix allows unrecognized row formats to remain isolated. Their
        // payload need not begin with the common fields of the supported row kinds.
        if (kind is not (1 or 2 or 3))
            return new(default, false, default, 0, new RdfConverterCondition.Unsupported(kind));

        var value = RdfCompiledScreenValues.ReadValue(row);
        var flashing = RdfCompiledScreenValues.ReadBoolean(row);
        var alternate = RdfCompiledScreenValues.ReadValue(row);
        var rate = row.ReadByte();
        RdfConverterCondition condition = kind switch
        {
            1 => new RdfConverterCondition.Expression(RdfCompiledScreenValues.ReadValue(row)),
            2 => new RdfConverterCondition.Range(
                row.ReadByte(),
                RdfCompiledScreenValues.ReadValue(row),
                RdfCompiledScreenValues.ReadValue(row)
            ),
            3 => new RdfConverterCondition.BitPattern(row.ReadUInt64(), row.ReadUInt64()),
            _ => throw new InvalidDataException("Unrecognized supported RDF converter row kind."),
        };
        row.RequireEnd();
        return new(value, flashing, alternate, rate, condition);
    }

    private static RdfDynamicSource.Script ReadScript(RdfBinaryReader reader)
    {
        var count = reader.ReadCount(MaximumChildren, 5);
        for (var index = 0; index < count; index++)
            RdfCompiledScreenValues.ReadSizedRecord(reader);
        return new(RdfCompiledScreenValues.ReadId(reader), count);
    }

    private static IReadOnlyList<RdfCompiledId> ReadExpressionTags(RdfBinaryReader reader)
    {
        var count = reader.ReadCount(MaximumChildren);
        var ids = new RdfCompiledId[count];
        for (var index = 0; index < count; index++)
            ids[index] = RdfCompiledScreenValues.ReadId(reader);
        return Array.AsReadOnly(ids);
    }
}

internal sealed record RdfDynamicBinding(
    uint ElementId,
    uint PropertyId,
    string? Name,
    RdfDynamicSource Source,
    RdfCompiledId ConverterId
);

internal abstract record RdfDynamicSource
{
    internal sealed record Tag(RdfCompiledId Id, bool IsDirect, bool AffectsCurrentQuality, byte Direction)
        : RdfDynamicSource;

    internal sealed record Script(RdfCompiledId Id, int TriggerCount) : RdfDynamicSource;

    internal sealed record ResourceList(RdfCompiledId List, RdfCompiledId TagId) : RdfDynamicSource;

    internal sealed record PropertyLink(uint ElementId, uint PropertyId, string? Name) : RdfDynamicSource;

    internal sealed record Flashing(RdfCompiledValue Value, RdfCompiledValue AlternateValue, byte Rate, byte Condition)
        : RdfDynamicSource;

    internal sealed record Expression(IReadOnlyList<RdfCompiledId> Tags) : RdfDynamicSource;
}

internal sealed record RdfValueConverter(
    byte Kind,
    RdfCompiledValue DefaultValue,
    IReadOnlyList<RdfValueConverterRow> Rows,
    string Expression
);

internal sealed record RdfValueConverterRow(
    RdfCompiledValue Value,
    bool Flashing,
    RdfCompiledValue AlternateValue,
    byte Rate,
    RdfConverterCondition Condition
);

internal abstract record RdfConverterCondition
{
    internal sealed record Expression(RdfCompiledValue Value) : RdfConverterCondition;

    internal sealed record Range(byte Mode, RdfCompiledValue From, RdfCompiledValue To) : RdfConverterCondition;

    internal sealed record BitPattern(ulong Condition, ulong Relevant) : RdfConverterCondition;

    internal sealed record Unsupported(byte Kind) : RdfConverterCondition;
}
