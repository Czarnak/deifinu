using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class RdfFaceplateInterfaceMapper
{
    internal static void Map(
        RdfFaceplateInterfaceData data,
        IDictionary<string, object?> result,
        Func<RdfCompiledId, object?>? resolveReference = null,
        CancellationToken cancellationToken = default,
        uint resourceSystemId = RdfDeviceIdentity.LegacyResourceSystemId
    )
    {
        var localNames = data.LocalTags.ToDictionary(tag => tag.ObjectId, tag => tag.Name);
        result["localTags"] = data.LocalTags.Select(tag => MapLocalTag(tag, cancellationToken)).ToArray();
        result["interface"] = data.Properties.Select(MapProperty).ToArray();
        result["customTypes"] = Array.Empty<object>();
        if (data.Events.Count > 0)
        {
            result["interfaceEvents"] = data.Events.Select(@event =>
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    return new
                    {
                        @event.Name,
                        @event.Description,
                        Params = @event.Parameters.Select(parameter =>
                        {
                            var mapped = MapSignature(parameter.Name, parameter.Signature);
                            mapped.Add("isArray", parameter.Signature.IsArray);
                            return mapped;
                        }).ToArray(),
                    };
                }).ToArray();
        }

        Dictionary<string, object?> MapProperty(RdfFaceplateInterfaceProperty property)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (property is RdfFaceplateInterfaceProperty.TagProperty tag)
            {
                var name = localNames[tag.LocalTagId];
                return new()
                {
                    ["$type"] = "VCS20FaceplateTagProperty",
                    ["name"] = tag.Name,
                    ["tagType"] = DataTypeName(tag.DataType),
                    ["tagPropertyType"] = tag.Kind == 1 ? "SimpleTag" : "ComplexTag",
                    ["supportedStructerdTagType"] = MapSupportedStructure(tag.SupportedStructure),
                    ["localTag"] = tag.LocalTagId,
                    ["localTagName"] = name,
                };
            }

            var item = (RdfFaceplateInterfaceProperty.ItemProperty)property;
            var mapped = MapSignature(item.Name, item.Signature);
            mapped["$type"] = "VCS20FaceplateProperty";
            if (item.DefaultValue is { } defaultValue)
            {
                mapped.Add("defaultValue", MapValue(defaultValue));
            }
            mapped.Add("range", item.Range is { } range ? MapValue(range) : null);
            mapped.Add("isArray", item.Signature.IsArray);
            return mapped;
        }

        object? MapValue(RdfCompiledValue value) => RdfFaceplateMapper.MapCompiledValue(
            value,
                id => id.SystemId == resourceSystemId && resolveReference is not null
                ? resolveReference(id)
                : RdfFaceplateMapper.MapReference(id),
            cancellationToken
        );
    }

    private static Dictionary<string, object?> MapSupportedStructure(RdfCompiledId reference)
    {
        var result = new Dictionary<string, object?> { ["flags"] = reference.Flags };
        if (reference.SystemId is { } systemId)
        {
            result.Add("systemId", systemId);
        }
        if (reference.ObjectId is { } objectId)
        {
            result.Add("objectId", objectId);
        }
        if (reference.ElementId is { } elementId)
        {
            result.Add("elementId", elementId);
        }
        if (reference.DetailId is { } detailId)
        {
            result.Add("detailId", detailId);
        }
        return result;
    }

    private static Dictionary<string, object?> MapSignature(string name, RdfInterfaceSignature signature) =>
        new()
        {
            ["name"] = name,
            ["typeSpecifier"] = TypeSpecifierName(signature.TypeSpecifier),
            ["typeDescriptorId"] = signature.TypeDescriptorId,
            ["typeDescriptorName"] = signature.TypeDescriptorName.Length > 0
                ? signature.TypeDescriptorName
                : null,
        };

    private static Dictionary<string, object?> MapLocalTag(RdfLocalTag tag, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var result = new Dictionary<string, object?>
        {
            ["$type"] = tag.Members is null ? "VCS20LocalSimpleTag" : "VCS20LocalStructureTag",
            ["objectId"] = tag.ObjectId,
            ["name"] = tag.Name,
            ["dataType"] = DataTypeName(tag.DataType),
            ["isPublic"] = tag.IsPublic,
        };
        if (tag.Members is { } members)
        {
            result.Add("member", members.Select(member => MapMember(member, 1, cancellationToken)).ToArray());
        }
        else
        {
            result.Add("flags", tag.Flags);
        }
        return result;
    }

    private static Dictionary<string, object?> MapMember(
        RdfLocalTagMember member,
        byte parentKind,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var result = new Dictionary<string, object?>();
        if (parentKind != 2 || member.Kind != 0)
        {
            result.Add("$type", member.Kind switch
            {
                0 => "VCS20LocalSimpleTagMember",
                1 => "VCS20LocalStructureTagMember",
                2 => "VCS20LocalArrayTagMember",
                _ => throw new InvalidDataException("Unsupported RDF faceplate local tag member kind."),
            });
        }
        result.Add("elementId", member.ElementId);
        result.Add("name", member.Name);
        result.Add("dataType", DataTypeName(member.DataType));
        if (member.Members is { } children)
        {
            result.Add("member", children.Select(child => MapMember(child, member.Kind, cancellationToken)).ToArray());
            if (member.Kind == 1)
            {
                result.Add("alarming", null);
            }
        }
        else
        {
            result.Add("flags", member.Flags);
        }
        return result;
    }

    private static string TypeSpecifierName(uint value)
    {
        var name = value switch
        {
            1 => "Bool",
            3 => "Int",
            4 => "DInt",
            6 => "USInt",
            7 => "UInt",
            8 => "UDInt",
            10 => "Real",
            11 => "LReal",
            14 => "String",
            26 => "Ref",
            27 => "SRef",
            0x502 => "Color",
            _ => throw new InvalidDataException("An RDF interface uses an unsupported type specifier."),
        };
        return $"{name}, 0x{value:X}";
    }

    private static string DataTypeName(byte value)
    {
        var name = value switch
        {
            1 => "Bool",
            3 => "Int",
            4 => "DInt",
            6 => "USInt",
            7 => "UInt",
            8 => "UDInt",
            10 => "Real",
            11 => "LReal",
            12 => "LTime",
            14 => "String",
            30 => "Struct",
            65 => "BoolArray",
            67 => "IntArray",
            76 => "LTimeArray",
            _ => throw new InvalidDataException("An RDF interface uses an unsupported local tag data type."),
        };
        return $"ChromDataType_{name}";
    }
}
