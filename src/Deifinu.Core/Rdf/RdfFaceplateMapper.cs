using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Core.Faceplates;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class RdfFaceplateMapper
{
    private static readonly JsonSerializerOptions DefinitionJson = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    internal static JsonElement Map(
        RdfFaceplate faceplate,
        CancellationToken cancellationToken,
        Func<RdfCompiledId, object?>? resolveReference = null,
        Action<string>? addDiagnostic = null,
        Func<RdfCompiledId, string?>? resolveFaceplate = null,
        Action<string, string>? addWarning = null,
        uint resourceSystemId = RdfDeviceIdentity.LegacyResourceSystemId
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var compiledName = FaceplatePackage.ExpectedCompiledName(faceplate.Type, faceplate.Version)
            ?? throw new IOException("Definition lacks an exact type and version.");
        if (faceplate.Visual is { } visual)
        {
            addDiagnostic ??= _ => { };
            return MapNative(
                faceplate,
                visual,
                compiledName,
                resolveReference ?? MapReference,
                resolveFaceplate,
                addDiagnostic,
                addWarning ?? ((_, message) => addDiagnostic(message)),
                resourceSystemId,
                cancellationToken
            );
        }
        var definition = JsonSerializer.SerializeToElement(
            new
            {
                faceplate.Type,
                faceplate.Version,
                CompiledName = compiledName,
                Faceplate = faceplate.Faceplate is { } root
                    ? MapElement(root, cancellationToken)
                    : null,
                ScreenItems = MapEntries(
                    faceplate.ScreenItems,
                    item => MapElement(item, cancellationToken),
                    cancellationToken
                ),
                @interface = MapEntries(faceplate.Interface, MapNamedEntry, cancellationToken),
                LocalTags = MapEntries(faceplate.LocalTags, MapNamedEntry, cancellationToken),
            },
            DefinitionJson
        );
        cancellationToken.ThrowIfCancellationRequested();
        FaceplateDefinitionContract.Validate(definition);
        return definition;
    }

    private static JsonElement MapNative(
        RdfFaceplate faceplate,
        RdfCompiledFaceplateVisual visual,
        string compiledName,
        Func<RdfCompiledId, object?> resolveReference,
        Func<RdfCompiledId, string?>? resolveFaceplate,
        Action<string> addDiagnostic,
        Action<string, string> addWarning,
        uint resourceSystemId,
        CancellationToken cancellationToken
    )
    {
        var elements = new Dictionary<uint, Dictionary<string, object?>>();
        foreach (var item in visual.Items)
        {
            elements.Add(item.ElementId, MapCompiledItem(item));
        }
        var localTagParts = ProjectTagAliases(visual, faceplate.InterfaceData, elements, cancellationToken);
        foreach (var part in visual.Parts)
        {
            var item = MapCompiledItem(part.Item, localTagParts.Contains(part.Item.ElementId));
            item.Add("property", part.ParentPropertyId);
            if (part.ParentPropertyName is { } name)
            {
                item.Add("propertyName", name);
            }
            elements.Add(part.Item.ElementId, item);
        }
        foreach (var part in visual.Parts)
        {
            var owner = elements[part.ParentItemId];
            if (!owner.TryGetValue("parts", out var value))
            {
                value = new List<Dictionary<string, object?>>();
                owner.Add("parts", value);
            }
            ((List<Dictionary<string, object?>>)value!).Add(elements[part.Item.ElementId]);
        }

        var result = new Dictionary<string, object?>
        {
            ["type"] = faceplate.Type,
            ["version"] = faceplate.Version,
            ["compiledName"] = compiledName,
            ["faceplate"] = elements[visual.Items[0].ElementId],
            ["screenItems"] = visual.Items.Skip(1).Select(item => elements[item.ElementId]).ToArray(),
            ["unresolved"] = Array.Empty<string>(),
        };
        if (faceplate.InterfaceData is { } interfaceData)
        {
            RdfFaceplateInterfaceMapper.Map(
                interfaceData, result, resolveReference, cancellationToken, resourceSystemId
            );
        }
        if (faceplate.Dynamics is not null)
        {
            RdfFaceplateDynamicsMapper.Map(
                faceplate, elements, resolveReference, addDiagnostic, cancellationToken,
                addWarning, resourceSystemId
            );
        }
        if (faceplate.Events is { } events && faceplate.ScriptModules is { } modules)
        {
            var scripts = RdfFaceplateScriptsMapper.Map(
                events,
                modules,
                elements.Keys.ToHashSet(),
                id => RdfFaceplatePropertyNames.TryGet(id, out var property) ? property : null,
                addDiagnostic,
                cancellationToken
            );
            result["scriptModules"] = scripts.Modules;
            foreach (var (id, entries) in scripts.EventsByElementId)
            {
                elements[id]["events"] = entries;
            }
        }

        var definition = JsonSerializer.SerializeToElement(result, DefinitionJson);
        cancellationToken.ThrowIfCancellationRequested();
        FaceplateDefinitionContract.Validate(definition);
        return definition;

        Dictionary<string, object?> MapCompiledItem(RdfCompiledScreenItem item, bool localTagPart = false)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var type = RdfFaceplatePropertyNames.ItemType(item.TypeId);
            if (type is null)
            {
                addDiagnostic($"Unmapped compiled screen item type {item.TypeId} on element {item.ElementId}.");
                type = "Unknown";
            }
            var properties = new Dictionary<string, object?>(StringComparer.Ordinal);
            foreach (var property in item.Properties)
            {
                if (!RdfFaceplatePropertyNames.TryGet(property.Id, out var label))
                {
                    // This observed root flag is retained under the historical opaque key.
                    if (item.TypeId != 20001 || property.Id != 4294900693)
                    {
                        addDiagnostic($"Unmapped compiled screen property {property.Id} on element {item.ElementId}.");
                    }
                    label = $"unnamedProperty_{property.Id}";
                }
                if (property.OptionalName is { } propertyName)
                {
                    label = propertyName;
                }
                var value = localTagPart
                    ? MapCompiledValue(property.Value, MapReference, cancellationToken)
                    : MapCompiledProperty(item.ElementId, property);
                if (!properties.TryAdd(label, value))
                {
                    throw new InvalidDataException($"Ambiguous compiled property {property.Id} on element {item.ElementId}.");
                }
            }

            var element = new Dictionary<string, object?>
            {
                ["elementId"] = item.ElementId,
                ["type"] = type,
                ["properties"] = properties,
            };
            if (type == "Unknown")
            {
                element.Add("compiledTypeId", item.TypeId);
            }
            if (item.Flags != 0)
            {
                addDiagnostic($"Unsupported compiled screen flags {item.Flags} on element {item.ElementId}.");
                element.Add("compiledFlags", item.Flags);
            }
            return element;
        }

        object? MapCompiledProperty(uint elementId, RdfCompiledScreenProperty property)
        {
            // Authorization uses the same identifier layout as text and images. It must
            // survive as a restriction even when its IDs coincide with a real resource.
            if (property.Id == 100 || property.OptionalName == "Authorization")
            {
                if (property is not
                    {
                        Id: 100,
                        OptionalName: null or "Authorization",
                        Value: { Type: 26, Value: RdfFaceplateValue.Reference authorization },
                    })
                    throw new InvalidDataException($"Unsupported compiled authorization on element {elementId}.");

                var id = authorization.Id;
                if (id.Flags == 0)
                    return null;
                if (id.SystemId == resourceSystemId
                    && id is { Flags: 7, ObjectId: not null, ElementId: not null, DetailId: null })
                    addWarning(
                        FaceplateDiagnostic.AuthorizationWarning,
                        "Compiled authorization is retained. Protected interactions are disabled offline."
                    );
                else
                    addDiagnostic($"Unsupported compiled authorization reference on element {elementId}.");
                return MapReference(id);
            }
            if (property.Id == 7049 && property.Value.Value is RdfFaceplateValue.Reference target)
            {
                if (resolveFaceplate?.Invoke(target.Id) is { } token)
                {
                    return token;
                }
                addDiagnostic($"Unresolved compiled child faceplate on element {elementId}.");
                return MapReference(target.Id);
            }

            return MapCompiledValue(
                property.Value,
                reference =>
                {
                    if (reference.SystemId == resourceSystemId)
                    {
                        return resolveReference(reference);
                    }
                    if (reference.Flags != 0 && reference.SystemId != 0)
                    {
                        addDiagnostic($"Unsupported compiled reference in property {property.Id} on element {elementId}.");
                    }
                    return MapReference(reference);
                },
                cancellationToken
            );
        }
    }

    // A named child interface part links a property on the child to a local tag on
    // its owner. Keep its ChromID and also project the container alias used by VCI.
    private static HashSet<uint> ProjectTagAliases(
        RdfCompiledFaceplateVisual visual,
        RdfFaceplateInterfaceData? data,
        IReadOnlyDictionary<uint, Dictionary<string, object?>> elements,
        CancellationToken cancellationToken
    )
    {
        var projected = new HashSet<uint>();
        if (!visual.Parts.Any(part => part.Item.TypeId == 4710))
            return projected;

        var parents = visual.Parts.Where(part => part.Item.TypeId == 900)
            .ToDictionary(part => part.Item.ElementId);
        var localTags = (data?.LocalTags ?? []).ToDictionary(tag => tag.ObjectId);
        foreach (var part in visual.Parts.Where(part => part.Item.TypeId == 4710))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (
                part.ParentPropertyId != 0
                || string.IsNullOrWhiteSpace(part.ParentPropertyName)
                || !parents.TryGetValue(part.ParentItemId, out var parent)
                || parent is not { ParentPropertyId: 52, ParentPropertyName: null }
                || !elements.TryGetValue(parent.ParentItemId, out var container)
                || container["type"] is not "HmiFaceplateContainer"
                || container["properties"] is not Dictionary<string, object?> properties
                || properties.GetValueOrDefault("ContainedType") is not string
            )
                throw new InvalidDataException($"Invalid compiled tag interface owner on element {part.Item.ElementId}.");

            if (
                part.Item.Properties is not [{ Id: 76, OptionalName: null, Value: { Type: 26, Value: RdfFaceplateValue.Reference target } }]
                || target.Id is not { Flags: 7, SystemId: uint.MaxValue, ObjectId: { } id, ElementId: 1, DetailId: null }
                || !localTags.TryGetValue(id, out var tag)
                || tag.Members is not null
            )
                throw new InvalidDataException($"Unresolved compiled tag interface on element {part.Item.ElementId}.");

            if (!properties.TryGetValue(".CustomProperties", out var custom))
            {
                custom = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
                properties.Add(".CustomProperties", custom);
            }
            if (custom is not Dictionary<string, Dictionary<string, string>> aliases
                || !aliases.TryAdd("." + part.ParentPropertyName, new() { ["Tag"] = tag.Name }))
                throw new InvalidDataException($"Ambiguous compiled tag interface on element {part.Item.ElementId}.");
            projected.Add(part.Item.ElementId);
        }
        return projected;
    }

    internal static object? MapReference(RdfCompiledId id)
    {
        if (id.Flags == 0 || id.SystemId == 0)
        {
            return null;
        }

        var reference = new Dictionary<string, object?>
        {
            ["$type"] = "ChromID",
            ["flags"] = id.Flags,
        };
        if (id.SystemId is { } systemId)
        {
            reference.Add("systemId", systemId);
        }
        if (id.ObjectId is { } objectId)
        {
            reference.Add("objectId", objectId);
        }
        if (id.ElementId is { } elementId)
        {
            reference.Add("elementId", elementId);
        }
        if (id.DetailId is { } detailId)
        {
            reference.Add("detailId", detailId);
        }
        return reference;
    }

    internal static object? MapCompiledValue(
        RdfCompiledValue value,
        Func<RdfCompiledId, object?> resolveReference,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        return value.Value switch
        {
            RdfFaceplateValue.Reference reference => resolveReference(reference.Id),
            RdfFaceplateValue.Array array => new Dictionary<string, object?>
            {
                ["$type"] = "ArrayOfAny",
                ["item"] = array.Values.Select(item => item is RdfFaceplateValue.Reference reference
                    ? resolveReference(reference.Id)
                    : MapValue(item, cancellationToken)).ToArray(),
            },
            RdfFaceplateValue.Number number when value.Type == 10 && double.IsFinite(number.Value)
                => (float)number.Value,
            RdfFaceplateValue.Number number when !double.IsFinite(number.Value)
                => throw new InvalidDataException("A compiled screen number is not finite."),
            _ => MapValue(value.Value, cancellationToken),
        };
    }

    private static object MapElement(
        RdfFaceplateElement element,
        CancellationToken cancellationToken
    ) =>
        new
        {
            element.Type,
            element.ElementId,
            Properties = element.Properties is { } properties
                ? MapProperties(properties, cancellationToken)
                : null,
        };

    private static object MapNamedEntry(RdfFaceplateNamedEntry entry) =>
        new { entry.Name, entry.DataType };

    private static object[]? MapEntries<T>(
        IReadOnlyList<T>? entries,
        Func<T, object> map,
        CancellationToken cancellationToken
    ) =>
        entries
            ?.Select(entry =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return map(entry);
            })
            .ToArray();

    private static Dictionary<string, object?> MapProperties(
        IReadOnlyDictionary<string, RdfFaceplateValue?> properties,
        CancellationToken cancellationToken
    ) => properties.ToDictionary(pair => pair.Key, pair => MapValue(pair.Value, cancellationToken));

    private static object? MapValue(RdfFaceplateValue? value, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return value switch
        {
            null => null,
            RdfFaceplateValue.Boolean boolean => boolean.Value,
            RdfFaceplateValue.Integer integer => integer.Value,
            RdfFaceplateValue.Number number => number.Value,
            RdfFaceplateValue.Text text => text.Value,
            RdfFaceplateValue.Array array => array
                .Values.Select(item => MapValue(item, cancellationToken))
                .ToArray(),
            RdfFaceplateValue.Object obj => MapProperties(obj.Members, cancellationToken),
            _ => throw new InvalidDataException("Unrecognized faceplate property value."),
        };
    }
}
