using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Core.Faceplates;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class RdfFaceplateDynamicsMapper
{
    private static readonly JsonSerializerOptions ConverterJson = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    internal static void Map(
        RdfFaceplate faceplate,
        IReadOnlyDictionary<uint, Dictionary<string, object?>> elements,
        Func<RdfCompiledId, object?> resolveReference,
        Action<string> addDiagnostic,
        CancellationToken cancellationToken,
        Action<string, string>? addWarning = null,
        uint resourceSystemId = RdfDeviceIdentity.LegacyResourceSystemId
    )
    {
        if (faceplate.Dynamics is not { } dynamics)
            return;
        addWarning ??= (_, message) => addDiagnostic(message);

        var perElement = new Dictionary<uint, Dictionary<string, object?>>();
        var ambiguous = new HashSet<(uint ElementId, string Property)>();
        var localTags = IndexLocalTags(faceplate, cancellationToken);
        var converterCache = new Dictionary<uint, (JsonElement Json, int ByteCount, bool Supported)>();
        var bytesRemaining = FaceplateFileReader.MaximumFileBytes;
        foreach (var binding in dynamics.Bindings)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!elements.TryGetValue(binding.ElementId, out var item))
            {
                addDiagnostic($"An RDF binding targets absent element {binding.ElementId}.");
                continue;
            }
            var property = PropertyName(binding.PropertyId, binding.Name);
            if (binding.PropertyId == 100 || property == "Authorization")
            {
                addDiagnostic($"Dynamic authorization is unsupported on element {binding.ElementId}.");
                continue;
            }
            if (string.IsNullOrEmpty(property))
            {
                addDiagnostic($"An RDF binding uses unsupported property {binding.PropertyId}.");
                continue;
            }
            if (!perElement.TryGetValue(binding.ElementId, out var properties))
            {
                properties = new(StringComparer.Ordinal);
                perElement.Add(binding.ElementId, properties);
                item["dynamics"] = properties;
            }
            var key = (binding.ElementId, property);
            if (ambiguous.Contains(key))
                continue;
            if (properties.Remove(property))
            {
                ambiguous.Add(key);
                addDiagnostic($"Multiple RDF bindings target the same property on element {binding.ElementId}.");
                continue;
            }
            properties.Add(property, Project(binding));
        }

        object? MapValue(RdfCompiledValue value) =>
            RdfFaceplateMapper.MapCompiledValue(value, resolveReference, cancellationToken);

        Dictionary<string, object?> Project(RdfDynamicBinding binding)
        {
            var projected = new Dictionary<string, object?>
            {
                ["flags"] = binding.Name is null ? 0 : 1,
            };
            if (binding.Name is { } name)
                projected["optionalName"] = new { name };
            switch (binding.Source)
            {
                case RdfDynamicSource.Tag tag:
                    projected["dynamicType"] = tag.Direction <= 1 ? "TagDynamic" : "UnsupportedTagDynamic";
                    projected["tagDynamic"] = new
                    {
                        tag = ProjectTag(tag.Id, localTags, addDiagnostic),
                        tag.IsDirect,
                        tag.AffectsCurrentQuality,
                        TwoWay = false,
                        Direction = tag.Direction switch
                        {
                            0 => "toProperty",
                            1 => "biDirectional",
                            _ => tag.Direction.ToString(CultureInfo.InvariantCulture),
                        },
                    };
                    if (tag.Direction == 1)
                        addWarning(
                            FaceplateDiagnostic.BidirectionalWriteWarning,
                            "Bidirectional RDF tag writes are unsupported in the offline viewer."
                        );
                    else if (tag.Direction > 1)
                        addDiagnostic($"Unsupported RDF tag direction {tag.Direction}.");
                    if (tag.AffectsCurrentQuality)
                        addWarning(
                            FaceplateDiagnostic.TagQualityWarning,
                            "RDF tag quality propagation is unsupported in the offline viewer."
                        );
                    if (!tag.IsDirect)
                        addDiagnostic("Indirect RDF tag addressing is unsupported.");
                    break;
                case RdfDynamicSource.ResourceList list:
                    projected["dynamicType"] = "ResourceListDynamic";
                    projected["resourceListDynamic"] = new
                    {
                        ResourceList = ProjectId(list.List),
                        Tag = ProjectId(list.TagId),
                    };
                    if (TagName(list.TagId, localTags) is null)
                        addDiagnostic("An RDF list binding refers to an unavailable local tag.");
                    break;
                case RdfDynamicSource.PropertyLink link:
                    projected["dynamicType"] = "PropertyLinkDynamic";
                    projected["propertyLinkDynamic"] = new
                    {
                        SourceScreenItemElemtId = link.ElementId,
                        SourcePropertyId = PropertyName(link.PropertyId, null)
                            ?? link.PropertyId.ToString(CultureInfo.InvariantCulture),
                        Flags = link.Name is null ? 0 : 1,
                        OptionalName = link.Name is { } sourceName ? new { Name = sourceName } : null,
                    };
                    if (link.Name is null || !elements.ContainsKey(link.ElementId))
                        addDiagnostic("An RDF property link lacks a supported source property.");
                    break;
                case RdfDynamicSource.Expression expression:
                    projected["dynamicType"] = "ExpressionDynamic";
                    if (expression.Tags.Count != 0)
                        projected["expressionDynamic"] = new { Tag = expression.Tags.Select(ProjectId).ToArray() };
                    if (expression.Tags.Any(id => TagName(id, localTags) is null))
                        addDiagnostic("An RDF expression binding refers to an unavailable local tag.");
                    break;
                case RdfDynamicSource.Script script:
                    projected["dynamicType"] = "UnsupportedScriptDynamic";
                    projected["scriptDynamic"] = new { Script = ProjectId(script.Id), script.TriggerCount };
                    addDiagnostic("RDF script dynamization triggers are unsupported.");
                    break;
                case RdfDynamicSource.Flashing flashing:
                    projected["dynamicType"] = "UnsupportedFlashingDynamic";
                    projected["flashingDynamic"] = new
                    {
                        Value = MapValue(flashing.Value),
                        AlternateValue = MapValue(flashing.AlternateValue),
                        flashing.Rate,
                        flashing.Condition,
                    };
                    addDiagnostic("Standalone RDF flashing bindings are unsupported.");
                    break;
                default:
                    throw new InvalidDataException("Unknown decoded RDF binding.");
            }

            projected["valueConverter"] = null;
            var converterId = binding.ConverterId;
            if (converterId.ObjectId is { } id && id != 0)
            {
                if (dynamics.Converters.TryGetValue(id, out var converter)
                    && IsLocalConverter(converterId, binding.Source, resourceSystemId))
                {
                    if (!converterCache.TryGetValue(id, out var cached))
                    {
                        var json = JsonSerializer.SerializeToElement(
                            ProjectConverter(id, converter, out var supported),
                            ConverterJson
                        );
                        cached = (json, Encoding.UTF8.GetByteCount(json.GetRawText()), supported);
                        converterCache.Add(id, cached);
                    }
                    bytesRemaining -= cached.ByteCount;
                    if (bytesRemaining < 0)
                        throw new InvalidDataException("Projected RDF converters exceed the maximum faceplate definition size.");
                    projected["valueConverter"] = cached.Json;
                    if (!cached.Supported)
                        projected["dynamicType"] = "UnsupportedValueConverterDynamic";
                    else if (binding.Source is RdfDynamicSource.Expression && converter.Kind != 6)
                    {
                        addDiagnostic($"An RDF expression binding refers to converter {id} without an expression table.");
                        projected["dynamicType"] = "UnsupportedValueConverterDynamic";
                    }
                }
                else
                {
                    addDiagnostic($"RDF converter {id} is missing or has an unsupported reference.");
                    projected["valueConverter"] = ProjectId(converterId);
                    projected["dynamicType"] = "UnsupportedValueConverterDynamic";
                }
            }
            else if (binding.Source is RdfDynamicSource.Expression)
            {
                addDiagnostic("An RDF expression binding has no converter.");
            }
            return projected;
        }

        object ProjectConverter(uint id, RdfValueConverter converter, out bool supported)
        {
            var conditionType = converter.Kind switch
            {
                1 => "Range",
                5 => "SingleBit",
                6 => "Expression",
                _ => "Unsupported",
            };
            if (converter.Rows.Any(row => !Matches(converter.Kind, row.Condition) || row.Flashing && row.Rate != 1))
                conditionType = "Unsupported";
            supported = conditionType != "Unsupported";
            if (!supported)
                addDiagnostic($"RDF converter {id} has an unsupported table or row kind.");

            var table = new Dictionary<string, object?>
            {
                ["conditionType"] = conditionType,
                ["defaultValue"] = MapValue(converter.DefaultValue),
            };
            if (converter.Rows.Count != 0)
                table["mappingEntry"] = converter.Rows.Count == 1
                    ? ProjectRow(converter.Rows[0])
                    : converter.Rows.Select(ProjectRow).ToArray();
            return new Dictionary<string, object?>
            {
                ["objectId"] = id,
                ["mappingTable"] = table,
                ["expression"] = converter.Expression.Length == 0 ? null : converter.Expression,
            };
        }

        Dictionary<string, object?> ProjectRow(RdfValueConverterRow row)
        {
            if (row.Condition is RdfConverterCondition.Unsupported unsupported)
                return new() { ["rowKind"] = unsupported.Kind };

            var result = new Dictionary<string, object?>
            {
                ["$type"] = row.Condition switch
                {
                    RdfConverterCondition.Range => "VCS20RangeMappingEntry",
                    RdfConverterCondition.BitPattern => "VCS20BitMappingEntry",
                    RdfConverterCondition.Expression => "VCS20SimpleMappingEntry",
                    _ => null,
                },
                ["value"] = MapValue(row.Value),
                ["flashing"] = row.Flashing,
                ["alternateValue"] = MapValue(row.AlternateValue),
                ["rate"] = row.Rate == 1 ? "Medium" : row.Rate.ToString(CultureInfo.InvariantCulture),
            };
            switch (row.Condition)
            {
                case RdfConverterCondition.Range range:
                    result["rangeType"] = range.Mode == 1
                        ? "Range"
                        : range.Mode.ToString(CultureInfo.InvariantCulture);
                    result["from"] = MapValue(range.From);
                    result["to"] = MapValue(range.To);
                    break;
                case RdfConverterCondition.BitPattern bit:
                    result["condition"] = ExactInteger(bit.Condition);
                    result["relevant"] = ExactInteger(bit.Relevant);
                    break;
                case RdfConverterCondition.Expression expression:
                    result["condition"] = MapValue(expression.Value);
                    break;
            }
            return result;
        }
    }

    private static bool IsLocalConverter(RdfCompiledId id, RdfDynamicSource source, uint resourceSystemId) =>
        id is { Flags: 7, SystemId: uint.MaxValue, ElementId: 0 }
        || source is RdfDynamicSource.Expression && id.Flags == 3 && id.SystemId == resourceSystemId;

    private static bool Matches(byte kind, RdfConverterCondition condition) => (kind, condition) switch
    {
        (1, RdfConverterCondition.Range { Mode: 1 }) => true,
        (5, RdfConverterCondition.BitPattern { Relevant: > 0 } pattern) =>
            (pattern.Relevant & (pattern.Relevant - 1)) == 0
                && (pattern.Condition == 0 || pattern.Condition == pattern.Relevant),
        (6, RdfConverterCondition.Expression { Value.Type: 14 }) => true,
        _ => false,
    };

    private static object ExactInteger(ulong value) =>
        value <= 9_007_199_254_740_991 ? value : value.ToString(CultureInfo.InvariantCulture);

    private static string? PropertyName(uint id, string? name) =>
        name ?? (RdfFaceplatePropertyNames.TryGet(id, out var property) ? property : null);

    private static object ProjectTag(
        RdfCompiledId id,
        IReadOnlyDictionary<(uint ObjectId, uint ElementId), string?> localTags,
        Action<string> addDiagnostic
    )
    {
        var name = TagName(id, localTags);
        if (name is null)
            addDiagnostic("An RDF tag reference could not be resolved in the faceplate local tag tree.");
        return new { RefType = "ID", IdRef = ProjectId(id), Name = name };
    }

    private static string? TagName(
        RdfCompiledId id,
        IReadOnlyDictionary<(uint ObjectId, uint ElementId), string?> localTags
    ) => id is { Flags: 7, SystemId: uint.MaxValue, ObjectId: { } tag, ElementId: { } element }
        ? localTags.GetValueOrDefault((tag, element))
        : null;

    private static IReadOnlyDictionary<(uint ObjectId, uint ElementId), string?> IndexLocalTags(
        RdfFaceplate faceplate,
        CancellationToken cancellationToken
    )
    {
        var names = new Dictionary<(uint ObjectId, uint ElementId), string?>();
        foreach (var tag in faceplate.InterfaceData?.LocalTags ?? [])
        {
            cancellationToken.ThrowIfCancellationRequested();
            Add(tag.ObjectId, 1, tag.Name);
            Visit(tag.ObjectId, tag.Name, tag.DataType, tag.Members);
        }
        return names;

        void Visit(uint objectId, string parent, byte parentType, IReadOnlyList<RdfLocalTagMember>? members)
        {
            foreach (var member in members ?? [])
            {
                cancellationToken.ThrowIfCancellationRequested();
                var name = member.Name.StartsWith('.') ? member.Name[1..] : member.Name;
                var path = parent + "." + name;
                // Only these array types occurred in the reviewed local tag trees.
                if (parentType is 65 or 67 or 76)
                {
                    var index = name.StartsWith('[') && name.EndsWith(']') ? name[1..^1] : name;
                    if (index.Length != 0 && index.All(char.IsAsciiDigit))
                        path = $"{parent}[{index}]";
                }
                Add(objectId, member.ElementId, path);
                Visit(objectId, path, member.DataType, member.Members);
            }
        }

        void Add(uint objectId, uint elementId, string name)
        {
            var key = (objectId, elementId);
            if (!names.TryAdd(key, name))
                names[key] = null;
        }
    }

    private static Dictionary<string, object> ProjectId(RdfCompiledId id)
    {
        var value = new Dictionary<string, object> { ["flags"] = id.Flags };
        if (id.SystemId is { } system)
            value.Add("systemId", system);
        if (id.ObjectId is { } target)
            value.Add("objectId", target);
        if (id.ElementId is { } element)
            value.Add("elementId", element);
        if (id.DetailId is { } detail)
            value.Add("detailId", detail);
        return value;
    }
}
