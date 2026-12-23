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

internal sealed record RdfReadRequest(string InputPath, RdfFeature Feature)
{
    public RdfReadBudget? Budget { get; init; }
    internal RdfDeviceIdentity? Device { get; init; }
    internal string? FaceplateType { get; init; }
    internal string? FaceplateVersion { get; init; }
    internal uint? FaceplateObjectId { get; init; }
}

internal sealed record RdfDiagnostic(
    RdfDiagnosticSeverity Severity,
    string Code,
    string Message,
    int? CatalogId = null,
    int? RecordId = null,
    int? CollectionId = null,
    RdfListKind? ListKind = null
);

internal sealed record RdfReadResult(
    RdfSnapshot? Snapshot,
    IReadOnlyList<RdfDiagnostic> Diagnostics
)
{
    internal RdfGraphicsLibrary? GraphicsLibrary { get; init; }
}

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
)
{
    public string? ProjectName { get; init; }
    public Guid? ProjectId { get; init; }
    public string? SoftwareName { get; init; }
    public string? StationName { get; init; }
    public string? DeviceType { get; init; }
    public bool HasUnsavedCompile { get; init; }
    // Older captures without general/main.rdf used the original resource namespace.
    internal const uint LegacyResourceSystemId = 3;
    internal uint ResourceSystemId { get; init; } = LegacyResourceSystemId;
    public IReadOnlyDictionary<int, string> Faceplates { get; init; } =
        new Dictionary<int, string>();
    public IReadOnlyDictionary<
        (int CollectionId, int ElementId),
        string
    > ElementNames { get; init; } = new Dictionary<(int, int), string>();
}
