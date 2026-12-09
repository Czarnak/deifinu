using Deifinu.Core.Vci;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Graphics;

internal readonly record struct GraphicPropertyKey(string Item, string Property)
{
    public static bool IsGraphicProperty(string? property) =>
        property is "Graphic" or "AlternateGraphic";
}

internal sealed record VciStaticGraphic(GraphicPropertyKey Property, string Name);

internal enum GraphicConverterKind
{
    Tag,
    Expression,
}

internal sealed record VciGraphicConverter(
    GraphicPropertyKey Property,
    GraphicConverterKind Kind,
    string? Default,
    IReadOnlyList<string?> Entries
);

internal sealed record VciGraphicReferences(
    string ScreenName,
    IReadOnlyList<VciStaticGraphic> Static,
    IReadOnlyList<VciGraphicConverter> Converters
)
{
    public static VciGraphicReferences? Read(VciScreenPackage package)
    {
        var screens = VciSourceReader.Mapping(package.Screen.Document, "Screens");
        if (
            screens?.Children is not { Count: 1 } children
            || children.Single()
                is not {
                    Key: YamlScalarNode { Value: { Length: > 0 } screenName },
                    Value: YamlMappingNode screen,
                }
        )
        {
            return null;
        }

        var statics = new List<VciStaticGraphic>();
        var converters = new List<VciGraphicConverter>();
        var converterDefinitions = VciSourceReader.Mapping(screen, "ValueConverters");

        ReadItem(screenName, screen);
        if (VciSourceReader.Mapping(screen, "Layers") is { } layers)
        {
            foreach (var layer in layers.Children.Values.OfType<YamlMappingNode>())
            {
                ReadChildren(layer);
            }
        }

        return new VciGraphicReferences(screenName, statics.AsReadOnly(), converters.AsReadOnly());

        void ReadChildren(YamlMappingNode parent)
        {
            if (VciSourceReader.Mapping(parent, "Items") is not { } items)
            {
                return;
            }
            foreach (var (key, value) in items.Children)
            {
                if (
                    key is YamlScalarNode { Value: { Length: > 0 } name }
                    && value is YamlMappingNode item
                )
                {
                    ReadItem(name, item);
                }
            }
        }

        void ReadItem(string name, YamlMappingNode item)
        {
            foreach (var (key, value) in item.Children)
            {
                if (
                    key is YamlScalarNode { Value: { } property }
                    && GraphicPropertyKey.IsGraphicProperty(property)
                    && GraphicName(value) is { } graphic
                )
                {
                    statics.Add(new(new(name, property), graphic));
                }
            }

            if (VciSourceReader.Mapping(item, "Dynamics") is { } dynamics)
            {
                foreach (var (key, value) in dynamics.Children)
                {
                    if (value is not YamlMappingNode definition)
                    {
                        continue;
                    }

                    GraphicConverterKind? kind = Scalar(definition, "ObjectType") switch
                    {
                        "HmiTagDynamic" => GraphicConverterKind.Tag,
                        "HmiExpressionDynamic" => GraphicConverterKind.Expression,
                        _ => null,
                    };
                    var property = Scalar(definition, "Property")?.TrimStart('.')
                        ?? (key as YamlScalarNode)?.Value;
                    if (
                        property is null
                        || !GraphicPropertyKey.IsGraphicProperty(property)
                        || kind is null
                    )
                    {
                        continue;
                    }

                    var converter = VciSourceReader.Property(definition, "ValueConverter") switch
                    {
                        YamlScalarNode { Value: { } reference } => VciSourceReader.Mapping(
                            converterDefinitions,
                            reference
                        ),
                        YamlMappingNode inline => inline,
                        _ => null,
                    };
                    if (converter is null)
                    {
                        continue;
                    }

                    var defaultName = GraphicName(
                        VciSourceReader.Property(converter, "Default AS Ref")
                    );
                    var entries = VciSourceReader
                        .Mapping(converter, "Entries")
                        ?.Children.Values.Select(entry =>
                            GraphicName(
                                VciSourceReader.Property(entry as YamlMappingNode, "Value AS Ref")
                            )
                        )
                        .ToArray()
                        ?? [];
                    if (defaultName is not null || entries.Any(entry => entry is not null))
                    {
                        converters.Add(new(new(name, property), kind.Value, defaultName, entries));
                    }
                }
            }

            ReadChildren(item);
        }
    }

    private static string? Scalar(YamlMappingNode node, string key) =>
        (VciSourceReader.Property(node, key) as YamlScalarNode)?.Value;

    private static string? GraphicName(YamlNode? node)
    {
        const string prefix = "GraphicCollection.";
        return
            node is YamlScalarNode { Value: { } value }
            && value.Length > prefix.Length
            && value.StartsWith(prefix, StringComparison.Ordinal)
            ? value[prefix.Length..]
            : null;
    }
}
