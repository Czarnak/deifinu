using System.Globalization;
using System.Xml;
using System.Xml.Linq;

namespace Deifinu.Core.Graphics;

internal sealed record CompiledStaticGraphic(GraphicPropertyKey Property, int Id);

internal sealed record CompiledGraphicConverter(
    GraphicPropertyKey Property,
    GraphicConverterKind Kind,
    int? Default,
    IReadOnlyList<int?> Entries
);

internal sealed record CompiledGraphicReferences(
    IReadOnlyList<CompiledStaticGraphic> Static,
    IReadOnlyList<CompiledGraphicConverter> Converters,
    IReadOnlySet<string>? AmbiguousItems = null
)
{
    private static readonly XNamespace Rdf = "http://www.siemens.com/rdf";

    public static CompiledGraphicReferences Read(Stream xml, int graphicCollectionId)
    {
        using var reader = XmlReader.Create(
            xml,
            new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                MaxCharactersInDocument = 64 * 1024 * 1024,
            }
        );
        var root = XDocument.Load(reader).Root;
        if (root is null || root.Name != Rdf + "RDF")
        {
            throw new InvalidDataException("The decoded screen has no Siemens RDF root.");
        }

        var statics = new List<CompiledStaticGraphic>();
        var itemNames = new Dictionary<int, string>();
        var ambiguousItems = new HashSet<int>();
        foreach (
            var item in root.Descendants(Rdf + "screenItem")
                .Concat(root.Descendants(Rdf + "itemDescription"))
        )
        {
            var properties = Children(item, "property").ToArray();
            var name = Child(
                properties.FirstOrDefault(property =>
                    PropertyName(Child(property, "id")) == "Name"
                ),
                "value"
            )?.Value;
            if (string.IsNullOrEmpty(name))
            {
                continue;
            }

            if (Number(Child(item, "elementId")) is { } itemId && !itemNames.TryAdd(itemId, name))
            {
                ambiguousItems.Add(itemId);
            }
            foreach (var property in properties)
            {
                var propertyName = PropertyName(Child(property, "id"));
                if (
                    propertyName is not null
                    && GraphicPropertyKey.IsGraphicProperty(propertyName)
                    && GraphicId(Child(property, "value"), graphicCollectionId) is { } id
                )
                {
                    statics.Add(new(new(name, propertyName), id));
                }
            }
        }

        var tables = root.Descendants(Rdf + "valueConverter")
            .Select(node =>
                (Id: Number(Child(node, "objectId")), Table: Child(node, "mappingTable"))
            )
            .Where(item => item.Id.HasValue && item.Table is not null)
            .ToLookup(item => item.Id!.Value, item => item.Table!);
        var converters = new List<CompiledGraphicConverter>();
        foreach (var dynamic in root.Descendants(Rdf + "dynamic"))
        {
            var property = PropertyName(Child(dynamic, "propertyId"));
            GraphicConverterKind? kind = PropertyName(Child(dynamic, "dynamicType")) switch
            {
                "TagDynamic" => GraphicConverterKind.Tag,
                "ExpressionDynamic" => GraphicConverterKind.Expression,
                _ => null,
            };
            if (
                property is null
                || !GraphicPropertyKey.IsGraphicProperty(property)
                || kind is null
                || Number(Child(dynamic, "screenItemElementId")) is not { } target
                || ambiguousItems.Contains(target)
                || !itemNames.TryGetValue(target, out var itemName)
                || Number(Child(Child(dynamic, "valueConverter"), "objectId"))
                    is not { } converterId
            )
            {
                continue;
            }

            var matches = tables[converterId].ToArray();
            if (matches is not [var table])
            {
                continue;
            }

            var defaultId = GraphicId(Child(table, "defaultValue"), graphicCollectionId);
            var entries = Children(table, "mappingEntry")
                .Select(entry => GraphicId(Child(entry, "value"), graphicCollectionId))
                .ToArray();
            if (defaultId.HasValue || entries.Any(entry => entry.HasValue))
            {
                converters.Add(new(new(itemName, property), kind.Value, defaultId, entries));
            }
        }

        return new CompiledGraphicReferences(statics.AsReadOnly(), converters.AsReadOnly());
    }

    // The system ID varies with the collection (3 with 257 on a PC device, 1 with 1289 on a TH panel),
    // so the device's own collection ID alone identifies a graphic reference.
    private static int? GraphicId(XElement? value, int graphicCollectionId)
    {
        if (Number(Child(value, "objectId")) != graphicCollectionId)
        {
            return null;
        }
        var id = Number(Child(value, "elementId"));
        return id is > 0 ? id : null;
    }

    private static int? Number(XElement? node) =>
        int.TryParse(
            node?.Value.Trim(),
            NumberStyles.None,
            CultureInfo.InvariantCulture,
            out var number
        )
            ? number
            : null;

    private static string? PropertyName(XElement? node) => node?.Value.Split(',', 2)[0].Trim();

    private static XElement? Child(XElement? node, string name) => node?.Element(Rdf + name);

    private static IEnumerable<XElement> Children(XElement node, string name) =>
        node.Elements(Rdf + name);
}
