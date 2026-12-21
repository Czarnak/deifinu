namespace Deifinu.Rdf;

internal sealed record RdfFaceplateInterfaceData(
    IReadOnlyList<RdfFaceplateInterfaceProperty> Properties,
    IReadOnlyList<RdfFaceplateInterfaceEvent> Events,
    IReadOnlyList<RdfLocalTag> LocalTags
);

internal abstract record RdfFaceplateInterfaceProperty(string Name)
{
    internal sealed record TagProperty(
        string Name,
        byte DataType,
        byte Kind,
        RdfCompiledId SupportedStructure,
        uint LocalTagId
    ) : RdfFaceplateInterfaceProperty(Name);

    internal sealed record ItemProperty(
        string Name,
        RdfInterfaceSignature Signature,
        RdfCompiledValue? DefaultValue,
        RdfCompiledValue? Range
    ) : RdfFaceplateInterfaceProperty(Name);
}

internal sealed record RdfInterfaceSignature(
    uint TypeSpecifier,
    uint TypeDescriptorId,
    string TypeDescriptorName,
    bool IsArray
);

internal sealed record RdfFaceplateInterfaceEvent(
    string Name,
    string Description,
    IReadOnlyList<RdfFaceplateEventParameter> Parameters
);

internal sealed record RdfFaceplateEventParameter(string Name, RdfInterfaceSignature Signature);

internal sealed record RdfLocalTag(
    uint ObjectId,
    string Name,
    byte DataType,
    bool IsPublic,
    byte? Flags,
    IReadOnlyList<RdfLocalTagMember>? Members
);

internal sealed record RdfLocalTagMember(
    uint ElementId,
    string Name,
    byte DataType,
    byte Kind,
    byte? Flags,
    IReadOnlyList<RdfLocalTagMember>? Members
);

internal static class RdfFaceplateInterfaceReader
{
    private const uint InterfaceCatalog = 321;
    private const uint CustomTypeCatalog = 322;
    private const uint LocalTagCatalog = 336;

    internal static RdfFaceplateInterfaceData Read(RdfCatalogFile file, RdfCatalogRecord screen)
    {
        var (properties, events) = ReadInterface(file.RequireRoot(InterfaceCatalog).PayloadReader());
        var customTypes = file.RequireRoot(CustomTypeCatalog).PayloadReader();
        if (customTypes.ReadUInt32() != 0)
        {
            throw new InvalidDataException("A nonempty RDF faceplate custom-type catalog is unsupported.");
        }
        customTypes.RequireEnd();

        var localRecord = screen.Children.Keys.Any(key => key.CatalogId == LocalTagCatalog)
            ? screen.RequireChild(LocalTagCatalog)
            : null;
        var localTags = localRecord is null ? [] : ReadLocalTags(localRecord.PayloadReader());
        var namesById = localTags.ToDictionary(tag => tag.ObjectId);
        foreach (var tag in properties.OfType<RdfFaceplateInterfaceProperty.TagProperty>())
        {
            if (!namesById.TryGetValue(tag.LocalTagId, out var local) || local.DataType != tag.DataType)
            {
                throw new InvalidDataException("An RDF interface tag has no matching local tag type and ID.");
            }
        }
        return new(properties, events, localTags);
    }

    internal static (RdfFaceplateInterfaceProperty[] Properties, RdfFaceplateInterfaceEvent[] Events)
        ReadInterface(RdfBinaryReader reader)
    {
        var properties = new RdfFaceplateInterfaceProperty[reader.ReadCount(RdfReadBudget.MaxTableEntries, 8)];
        var names = new HashSet<string>(StringComparer.Ordinal);
        for (var index = 0; index < properties.Length; index++)
        {
            RequireInlineEntry(reader);
            var type = reader.ReadByte();
            var name = ReadName(reader, names);
            properties[index] = type switch
            {
                1 => ReadItemProperty(reader, name),
                2 => ReadTagProperty(reader, name),
                _ => throw new InvalidDataException("An RDF faceplate has an unsupported interface property kind."),
            };
        }

        var events = new RdfFaceplateInterfaceEvent[reader.ReadCount(RdfReadBudget.MaxTableEntries, 6)];
        names.Clear();
        for (var index = 0; index < events.Length; index++)
        {
            var name = ReadName(reader, names);
            var description = reader.ReadString();
            var parameters = new RdfFaceplateEventParameter[reader.ReadCount(RdfReadBudget.MaxTableEntries, 11)];
            var parameterNames = new HashSet<string>(StringComparer.Ordinal);
            for (var parameterIndex = 0; parameterIndex < parameters.Length; parameterIndex++)
            {
                var parameterName = ReadName(reader, parameterNames);
                var signature = ReadSignature(reader);
                parameters[parameterIndex] = new(
                    parameterName,
                    signature with { IsArray = RdfCompiledScreenValues.ReadBoolean(reader) }
                );
            }
            events[index] = new(name, description, parameters);
        }

        reader.RequireEnd();
        return (properties, events);
    }

    private static RdfInterfaceSignature ReadSignature(RdfBinaryReader reader) =>
        new(reader.ReadUInt32(), reader.ReadUInt32(), reader.ReadString(), false);

    private static RdfFaceplateInterfaceProperty.ItemProperty ReadItemProperty(
        RdfBinaryReader reader,
        string name
    )
    {
        var signature = ReadSignature(reader);
        var defaultValue = ReadOptionalValue(reader);
        var range = ReadOptionalValue(reader);
        return new(name, signature with { IsArray = RdfCompiledScreenValues.ReadBoolean(reader) }, defaultValue, range);
    }

    private static RdfCompiledValue? ReadOptionalValue(RdfBinaryReader reader)
    {
        var type = reader.ReadByte();
        return type == 0 ? null : RdfCompiledScreenValues.ReadValue(reader, type);
    }

    private static RdfFaceplateInterfaceProperty.TagProperty ReadTagProperty(RdfBinaryReader reader, string name)
    {
        var type = reader.ReadByte();
        var kind = reader.ReadByte();
        var reference = RdfCompiledScreenValues.ReadId(reader);
        if (kind is not (1 or 2) || (kind == 1 && reference.Flags != 0))
        {
            throw new InvalidDataException("An RDF faceplate has an unsupported interface tag kind.");
        }
        return new(name, type, kind, reference, reader.ReadUInt32());
    }

    internal static RdfLocalTag[] ReadLocalTags(RdfBinaryReader reader)
    {
        var tags = new RdfLocalTag[reader.ReadCount(RdfReadBudget.MaxTableEntries, 12)];
        var ids = new HashSet<uint>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        var remainingMembers = RdfReadBudget.MaxTableEntries;
        for (var index = 0; index < tags.Length; index++)
        {
            RequireInlineEntry(reader);
            var kind = reader.ReadByte();
            var objectId = ReadId(reader, ids);
            var name = ReadName(reader, names);
            var dataType = reader.ReadByte();
            var isPublic = RdfCompiledScreenValues.ReadBoolean(reader);
            tags[index] = kind switch
            {
                0 => new(objectId, name, dataType, isPublic, ReadTagFlags(reader), null),
                1 => new(objectId, name, dataType, isPublic, null,
                    ReadMembers(reader, new HashSet<uint>(), 1, ref remainingMembers)),
                _ => throw new InvalidDataException("An RDF faceplate has an unsupported local tag kind."),
            };
        }
        reader.RequireEnd();
        return tags;
    }

    private static RdfLocalTagMember[] ReadMembers(
        RdfBinaryReader reader,
        HashSet<uint> ids,
        int depth,
        ref int remainingMembers
    )
    {
        RdfReadBudget.CheckDepth(depth);
        var count = reader.ReadCount(remainingMembers, 12);
        remainingMembers -= count;
        var members = new RdfLocalTagMember[count];
        var names = new HashSet<string>(StringComparer.Ordinal);
        for (var index = 0; index < members.Length; index++)
        {
            RequireInlineEntry(reader);
            var kind = reader.ReadByte();
            var elementId = ReadId(reader, ids);
            var name = ReadName(reader, names);
            var dataType = reader.ReadByte();
            members[index] = kind switch
            {
                0 => new(elementId, name, dataType, kind, ReadTagFlags(reader), null),
                1 or 2 => new(elementId, name, dataType, kind, null,
                    ReadMembers(reader, ids, depth + 1, ref remainingMembers)),
                _ => throw new InvalidDataException("An RDF faceplate has an unsupported local tag member kind."),
            };
        }
        return members;
    }

    private static byte ReadTagFlags(RdfBinaryReader reader)
    {
        var flags = reader.ReadByte();
        if (flags != 0)
        {
            throw new InvalidDataException("An RDF faceplate has unsupported local tag flags.");
        }
        return flags;
    }

    private static void RequireInlineEntry(RdfBinaryReader reader)
    {
        if (reader.ReadUInt32() != 0)
        {
            throw new InvalidDataException("An RDF faceplate interface entry uses unsupported framing.");
        }
    }

    private static string ReadName(RdfBinaryReader reader, HashSet<string> seen)
    {
        var name = reader.ReadString();
        if (name.Length == 0 || !seen.Add(name))
        {
            throw new InvalidDataException("An RDF faceplate interface contains an empty or duplicate name.");
        }
        return name;
    }

    private static uint ReadId(RdfBinaryReader reader, HashSet<uint> seen)
    {
        var id = reader.ReadUInt32();
        if (!seen.Add(id))
        {
            throw new InvalidDataException("An RDF faceplate contains a duplicate local tag or member ID.");
        }
        return id;
    }
}
