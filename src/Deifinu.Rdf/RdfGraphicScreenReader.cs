namespace Deifinu.Rdf;

internal enum RdfGraphicProperty
{
    AlternateGraphic = 166,
    Graphic = 242,
}

internal enum RdfGraphicBinding
{
    Tag = 1,
    Expression = 7,
}

internal sealed record RdfScreenGraphic(
    string Item,
    RdfGraphicProperty Property,
    int GraphicId
);

internal sealed record RdfScreenGraphicConverter(
    string Item,
    RdfGraphicProperty Property,
    RdfGraphicBinding Binding,
    int? Default,
    IReadOnlyList<int?> Entries
);

internal sealed record RdfGraphicScreenReferences(
    IReadOnlyList<RdfScreenGraphic> Static,
    IReadOnlyList<RdfScreenGraphicConverter> Converters,
    IReadOnlySet<string> AmbiguousItems
);

/// <summary>Projects graphic references without interpreting bindings or expressions.</summary>
internal static class RdfGraphicScreenReader
{
    private const uint NameProperty = 2;
    private const uint ScreenCatalog = 273;
    private const uint ItemCatalog = 274;
    private const uint BindingCatalog = 275;
    private const uint PartCatalog = 288;
    private const uint ConverterCatalog = 293;
    private const int MaximumRecords = 65_536;
    private const int MaximumProperties = 4_096;
    private const int MaximumNestedRecords = 4_096;

    public static RdfGraphicScreenReferences Read(RdfCatalogFile file, int graphicCollectionId)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(graphicCollectionId);
        var root = file.RequireRoot(ScreenCatalog);
        var items = new Dictionary<uint, string>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        var ambiguousItems = new HashSet<string>(StringComparer.Ordinal);
        var itemIds = new HashSet<uint>();
        var statics = new List<RdfScreenGraphic>();
        ReadItems(root.RequireChild(ItemCatalog).PayloadReader(), parts: false);
        ReadItems(root.RequireChild(PartCatalog).PayloadReader(), parts: true);

        var bindings = ReadBindings(root.RequireChild(BindingCatalog).PayloadReader());
        var converters = new List<RdfScreenGraphicConverter>();
        if (bindings.Count != 0)
        {
            var tables = ReadConverters(
                root.RequireChild(ConverterCatalog).PayloadReader(),
                graphicCollectionId,
                bindings.Select(binding => binding.ConverterId).ToHashSet()
            );
            var ambiguousTargets = bindings
                .GroupBy(binding => (binding.ItemId, binding.Property))
                .Where(group => group.Skip(1).Any())
                .Select(group => group.Key)
                .ToHashSet();
            foreach (var binding in bindings)
            {
                if (!items.TryGetValue(binding.ItemId, out var item))
                {
                    continue;
                }
                if (ambiguousTargets.Contains((binding.ItemId, binding.Property)))
                {
                    ambiguousItems.Add(item);
                    continue;
                }
                if (tables.TryGetValue(binding.ConverterId, out var table))
                {
                    converters.Add(
                        new(item, binding.Property, binding.Kind, table.Default, table.Entries)
                    );
                }
            }
        }

        return new(statics.AsReadOnly(), converters.AsReadOnly(), ambiguousItems);

        void ReadItems(RdfBinaryReader reader, bool parts)
        {
            var count = reader.ReadCount(MaximumRecords, parts ? 22 : 13);
            for (var index = 0; index < count; index++)
            {
                if (parts)
                {
                    reader.Skip(sizeof(uint) * 2); // Parent item and property.
                    ReadOptionalName(reader);
                }

                reader.Skip(sizeof(uint) + sizeof(byte)); // Item type and flags.
                var id = reader.ReadUInt32();
                if (!itemIds.Add(id))
                {
                    throw new InvalidDataException($"Duplicate screen item element ID {id}.");
                }

                var propertyCount = reader.ReadCount(MaximumProperties, 6);
                string? name = null;
                int? graphic = null;
                int? alternate = null;
                var projectedKeys = new HashSet<uint>();
                for (var propertyIndex = 0; propertyIndex < propertyCount; propertyIndex++)
                {
                    var property = reader.ReadUInt32();
                    var value = ReadValue(reader);
                    ReadOptionalName(reader);
                    if (
                        (property is NameProperty or (uint)RdfGraphicProperty.Graphic
                            or (uint)RdfGraphicProperty.AlternateGraphic)
                        && !projectedKeys.Add(property)
                    )
                    {
                        throw new InvalidDataException(
                            $"Duplicate projected property {property} on screen item {id}."
                        );
                    }
                    switch (property)
                    {
                        case NameProperty:
                            name = value.Text;
                            break;
                        case (uint)RdfGraphicProperty.Graphic:
                            graphic = value.Reference.GraphicId(graphicCollectionId);
                            break;
                        case (uint)RdfGraphicProperty.AlternateGraphic:
                            alternate = value.Reference.GraphicId(graphicCollectionId);
                            break;
                    }
                }

                if (!string.IsNullOrEmpty(name))
                {
                    items.Add(id, name);
                    if (!names.Add(name))
                    {
                        ambiguousItems.Add(name);
                    }
                    if (graphic is { } primaryId)
                    {
                        statics.Add(new(name, RdfGraphicProperty.Graphic, primaryId));
                    }
                    if (alternate is { } alternateId)
                    {
                        statics.Add(new(name, RdfGraphicProperty.AlternateGraphic, alternateId));
                    }
                }
            }
            reader.RequireEnd();
        }
    }

    private static List<Binding> ReadBindings(RdfBinaryReader reader)
    {
        var bindings = new List<Binding>();
        var count = reader.ReadCount(MaximumRecords, 11);
        for (var index = 0; index < count; index++)
        {
            var item = reader.ReadUInt32();
            var property = reader.ReadUInt32();
            ReadOptionalName(reader);
            var kind = reader.ReadByte();
            switch (kind)
            {
                case 1: // Tag.
                    ReadReference(reader);
                    reader.Skip(3); // Direct, quality and direction flags.
                    break;
                case 2: // Script. Skip the framed triggers and script identifier.
                    var triggers = reader.ReadCount(MaximumNestedRecords, 5);
                    for (var trigger = 0; trigger < triggers; trigger++)
                    {
                        ReadSizedRecord(reader);
                    }
                    ReadChromId(reader);
                    break;
                case 3: // Resource list.
                    ReadChromId(reader);
                    ReadChromId(reader);
                    break;
                case 4: // Property link.
                    reader.Skip(sizeof(uint) * 2);
                    ReadOptionalName(reader);
                    break;
                case 6: // Flashing.
                    ReadValue(reader);
                    ReadValue(reader);
                    reader.Skip(2);
                    break;
                case 7: // Expression.
                    var references = reader.ReadCount(MaximumNestedRecords);
                    for (var reference = 0; reference < references; reference++)
                    {
                        ReadChromId(reader);
                    }
                    break;
                default:
                    throw new InvalidDataException($"Unsupported screen binding type {kind}.");
            }
            var converter = ReadChromId(reader);
            if (
                (property is (uint)RdfGraphicProperty.Graphic or (uint)RdfGraphicProperty.AlternateGraphic)
                && (kind is (byte)RdfGraphicBinding.Tag or (byte)RdfGraphicBinding.Expression)
            )
            {
                bindings.Add(new(item, (RdfGraphicProperty)property, (RdfGraphicBinding)kind, converter.ObjectId));
            }
        }
        reader.RequireEnd();
        return bindings;
    }

    private static Dictionary<uint, Converter> ReadConverters(
        RdfBinaryReader reader,
        int collection,
        IReadOnlySet<uint> requested
    )
    {
        var converters = new Dictionary<uint, Converter>();
        var converterIds = new HashSet<uint>();
        var count = reader.ReadCount(MaximumRecords, 11);
        for (var index = 0; index < count; index++)
        {
            var id = reader.ReadUInt32();
            if (id == 0 || !converterIds.Add(id))
            {
                throw new InvalidDataException($"Invalid or duplicate graphic converter ID {id}.");
            }

            var condition = reader.ReadByte();
            if (condition is not (1 or 4 or 5 or 6))
            {
                throw new InvalidDataException($"Unsupported value converter condition {condition}.");
            }
            var fallback = ReadValue(reader).Reference.GraphicId(collection);
            var entryCount = reader.ReadCount(MaximumNestedRecords, 6);
            var entries = requested.Contains(id) ? new int?[entryCount] : null;
            for (var entry = 0; entry < entryCount; entry++)
            {
                var row = ReadSizedRecord(reader);
                if (entries is null)
                {
                    continue;
                }
                var kind = row.ReadByte();
                if (kind is not (1 or 2 or 3))
                {
                    continue;
                }
                var value = ReadValue(row).Reference.GraphicId(collection);
                row.Skip(1); // Flashing flag.
                ReadValue(row); // Alternate value is independent of the primary slot.
                row.Skip(1); // Flashing rate.
                // Conditions are not used in the name join. The validated frame
                // bounds prevent them from overlapping adjacent slots.
                entries[entry] = value;
            }
            reader.ReadString(); // Optional expression source, never executed.
            if (entries is not null)
            {
                converters.Add(id, new(fallback, Array.AsReadOnly(entries)));
            }
        }
        reader.RequireEnd();
        return converters;
    }

    private static RdfBinaryReader ReadSizedRecord(RdfBinaryReader reader)
    {
        var size = reader.ReadUInt32();
        if (size < 5 || size - sizeof(uint) > reader.Remaining)
        {
            throw new InvalidDataException("A screen record extends outside its catalog.");
        }
        return reader.ReadSlice((int)size - sizeof(uint));
    }

    private static void ReadOptionalName(RdfBinaryReader reader)
    {
        switch (reader.ReadByte())
        {
            case 0:
                return;
            case 1:
                reader.ReadString();
                return;
            default:
                throw new InvalidDataException("Unsupported screen property or name flags.");
        }
    }

    private static void ReadReference(RdfBinaryReader reader)
    {
        if (reader.ReadByte() != 1)
        {
            throw new InvalidDataException("Unsupported screen reference type.");
        }
        ReadChromId(reader);
    }

    private static ScreenValue ReadValue(RdfBinaryReader reader)
    {
        var type = reader.ReadByte();
        switch (type)
        {
            case 1 or 6:
                reader.Skip(1);
                break;
            case 3 or 7:
                reader.Skip(2);
                break;
            case 4 or 8 or 10:
                reader.Skip(4);
                break;
            case 11:
                reader.Skip(8);
                break;
            case 14:
                return new(reader.ReadString(), default);
            case 26:
                return new(null, ReadChromId(reader));
            case 36 or 40:
                var elements = reader.ReadCount(MaximumRecords, sizeof(uint));
                reader.Skip(elements * sizeof(uint));
                break;
            case 59:
                var references = reader.ReadCount(MaximumRecords, 2);
                for (var index = 0; index < references; index++)
                {
                    ReadReference(reader);
                }
                break;
            default:
                throw new InvalidDataException($"Unsupported screen property value type {type}.");
        }
        return default;
    }

    private static ChromId ReadChromId(RdfBinaryReader reader)
    {
        var flags = reader.ReadByte();
        if (flags > 15)
        {
            throw new InvalidDataException("Unsupported screen identifier flags.");
        }
        if ((flags & 1) != 0)
        {
            reader.Skip(sizeof(uint)); // System ID varies across targets.
        }
        var objectId = (flags & 2) != 0 ? reader.ReadUInt32() : 0;
        var elementId = (flags & 4) != 0 ? reader.ReadUInt32() : 0;
        if ((flags & 8) != 0)
        {
            reader.Skip(sizeof(uint));
        }
        return new(flags, objectId, elementId);
    }

    private readonly record struct ChromId(byte Flags, uint ObjectId, uint ElementId)
    {
        public int? GraphicId(int collection) =>
            (Flags & 14) == 6 && ObjectId == collection && ElementId is > 0 and <= int.MaxValue
                ? (int)ElementId
                : null;
    }

    private readonly record struct ScreenValue(string? Text, ChromId Reference);

    private readonly record struct Binding(
        uint ItemId,
        RdfGraphicProperty Property,
        RdfGraphicBinding Kind,
        uint ConverterId
    );

    private sealed record Converter(int? Default, IReadOnlyList<int?> Entries);
}
