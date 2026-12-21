using Deifinu.Core.Graphics;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class RdfGraphicNameJoin
{
    public static GraphicNameJoin Create(
        RdfReadBudget budget,
        IProgress<GraphicNameJoinProgress>? progress = null
    )
    {
        return new(ReadAsync, progress);

        async Task<CompiledGraphicReferences> ReadAsync(
            string path,
            int collectionId,
            CancellationToken cancellationToken
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            var file = await RdfCatalogFile.ReadAsync(path, budget).ConfigureAwait(false);
            return Map(RdfGraphicScreenReader.Read(file, collectionId));
        }
    }

    private static CompiledGraphicReferences Map(RdfGraphicScreenReferences source) =>
        new(
            source.Static.Select(reference =>
                new CompiledStaticGraphic(
                    new(reference.Item, reference.Property.ToString()),
                    reference.GraphicId
                )
            ).ToArray(),
            source.Converters.Select(converter =>
                new CompiledGraphicConverter(
                    new(converter.Item, converter.Property.ToString()),
                    converter.Binding == RdfGraphicBinding.Tag
                        ? GraphicConverterKind.Tag
                        : GraphicConverterKind.Expression,
                    converter.Default,
                    converter.Entries
                )
            ).ToArray(),
            source.AmbiguousItems
        );
}
