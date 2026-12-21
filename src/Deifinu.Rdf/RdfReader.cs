namespace Deifinu.Rdf;

internal interface IRdfReader
{
    ValueTask<RdfReadResult> ReadAsync(RdfReadRequest request, CancellationToken cancellationToken);
}

internal enum RdfFeature
{
    Device,
    Graphics,
    Lists,
    Faceplates,
}

internal enum RdfDiagnosticSeverity
{
    Warning,
    Error,
}

internal sealed record RdfReadRequest(string InputPath, RdfFeature Feature);

internal sealed record RdfDiagnostic(
    RdfDiagnosticSeverity Severity,
    string Code,
    string Message,
    int? CatalogId = null,
    int? RecordId = null
);

internal sealed record RdfReadResult(
    RdfSnapshot? Snapshot,
    IReadOnlyList<RdfDiagnostic> Diagnostics
);

internal sealed record RdfSnapshot(
    RdfDeviceIdentity? Device,
    IReadOnlyList<RdfCatalog> Catalogs,
    IReadOnlyList<RdfGraphicAsset>? Graphics = null,
    IReadOnlyList<RdfResourceList>? Lists = null,
    IReadOnlyList<RdfFaceplate>? Faceplates = null
);

internal sealed record RdfCatalog(int Id, string Kind, int RecordCount);

internal sealed record RdfDeviceIdentity(
    string Name,
    string? TargetVersion,
    DateTimeOffset? CompiledAt,
    IReadOnlyDictionary<int, string>? Screens = null,
    int? GraphicCollectionId = null
);
