using System.Text.Json;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal sealed class NativeRdfFaceplateResources(
    CompiledGraphicsExport export,
    RdfDeviceIdentity device
)
{
    private readonly Dictionary<int, (GraphicsIndexEntry Entry, byte[] Data)> _assets =
        export.Assets.ToDictionary(asset => asset.Entry.Id);
    private RdfTextResources? _text;

    internal async Task ReadTextAsync(string savedDirectory, RdfReadBudget budget)
    {
        var directory = Path.Combine(savedDirectory, "general");
        var collections = new HashSet<int>();
        foreach (var path in Directory.EnumerateFiles(directory, RdfTextResources.SearchPattern))
        {
            budget.Check();
            if (RdfTextResources.TryReadPageIds(path, out var collection, out _))
                collections.Add(collection);
        }
        _text = await RdfTextResources.ReadAsync(directory, collections, budget).ConfigureAwait(false);
    }

    internal FaceplateEntry Map(
        RdfFaceplate faceplate,
        HashSet<string> diagnostics,
        Func<RdfCompiledId, string?> resolveFaceplate,
        CancellationToken cancellationToken,
        Action<string, string>? addWarning = null
    )
    {
        var referencedAssets = new Dictionary<string, ReadOnlyMemory<byte>>(StringComparer.Ordinal);
        var mapped = RdfFaceplateMapper.Map(
            faceplate,
            cancellationToken,
            resolveReference: ResolveReference,
            addDiagnostic: message => diagnostics.Add(message),
            resolveFaceplate: resolveFaceplate,
            addWarning: addWarning,
            resourceSystemId: device.ResourceSystemId
        );
        return FaceplatePackage.Create(JsonSerializer.SerializeToUtf8Bytes(mapped), referencedAssets);

        object? ResolveReference(RdfCompiledId reference)
        {
            if (reference.Flags == 0 || reference.SystemId == 0)
                return null;
            if (
                reference.SystemId == device.ResourceSystemId
                && reference is
                {
                    Flags: 7,
                    ObjectId: <= int.MaxValue and { } owner,
                    ElementId: <= int.MaxValue and { } element,
                }
            )
            {
                if (owner == device.GraphicCollectionId)
                {
                    if (_assets.TryGetValue((int)element, out var asset))
                    {
                        var path = FormattableString.Invariant($"graphics/graphic_{element}.{asset.Entry.Format}");
                        referencedAssets.TryAdd(path, asset.Data);
                        return new { graphic = path };
                    }
                }
                else if (
                    _text is not null
                    && _text.TryGetTranslations(
                        (int)owner,
                        (int)element,
                        out var translations,
                        out _,
                        requireEveryLocale: true
                    )
                )
                {
                    return new { text = translations };
                }
            }

            diagnostics.Add("A referenced graphic or localized text could not be resolved from this Saved compile.");
            return RdfFaceplateMapper.MapReference(reference);
        }
    }
}
