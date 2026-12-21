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
);
