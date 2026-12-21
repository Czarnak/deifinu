using System.Security.Cryptography;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

/// <summary>Projects resolved RDF resources into the existing bundle contracts.</summary>
internal static class RdfResourceMapper
{
    public static CompiledGraphicsExport Graphics(
        RdfDeviceIdentity device,
        IReadOnlyList<RdfGraphicAsset> graphics,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var images = new List<DecodedGraphic>(graphics.Count);
        var names = new Dictionary<int, string>();
        foreach (var graphic in graphics)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var format = graphic.Format switch
            {
                RdfGraphicFormat.Png => "png",
                RdfGraphicFormat.Svg => "svg",
                _ => throw new InvalidDataException("The RDF graphic format is unsupported."),
            };
            var bytes = graphic.Bytes.ToArray();
            images.Add(
                new(
                    graphic.Id,
                    format,
                    graphic.Width,
                    graphic.Height,
                    bytes,
                    Convert.ToHexStringLower(SHA256.HashData(bytes))
                )
            );
            if (graphic.Name is { } name)
            {
                names.Add(graphic.Id, name);
            }
        }

        return CompiledGraphicsExport.Build(
            new("compiled", device.Name, device.CompiledAt, "Native RDF"),
            images,
            names,
            [],
            skipped: 0,
            truncated: false
        );
    }

    public static CompiledListIndex Lists(
        IReadOnlyList<RdfResourceList> lists,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var textLists = new Dictionary<string, CompiledListDefinition>(StringComparer.Ordinal);
        var graphicLists = new Dictionary<string, CompiledListDefinition>(StringComparer.Ordinal);
        foreach (var list in lists)
        {
            var definitions = list.Kind switch
            {
                RdfListKind.Text => textLists,
                RdfListKind.Graphic => graphicLists,
                _ => throw new InvalidDataException("The RDF resource list kind is unsupported."),
            };
            definitions.Add(list.Name, List(list, cancellationToken));
        }
        return new(textLists, graphicLists);
    }

    internal static CompiledListDefinition List(
        RdfResourceList list,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var entries = new List<CompiledListEntry>(list.Entries.Count);
        foreach (var entry in list.Entries)
        {
            cancellationToken.ThrowIfCancellationRequested();
            entries.Add(MapEntry(entry));
        }
        var fallback = list.Default is { } defaultEntry ? MapEntry(defaultEntry) : null;
        var mode = list.Mode switch
        {
            RdfListMode.Value => "value",
            RdfListMode.BitNumber => "bit-number",
            RdfListMode.Bit => "bit",
            _ => throw new InvalidDataException("The RDF resource list mode is unsupported."),
        };
        return new(list.ObjectId, list.Id, entries, fallback, mode);
    }

    private static CompiledListEntry MapEntry(RdfListEntry entry) =>
        new(entry.Value, entry.From, entry.To, entry.Text, entry.Graphic);
}
