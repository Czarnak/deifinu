namespace Deifinu.Rdf;

internal sealed class RdfNativeReader : IRdfReader
{
    public async ValueTask<RdfReadResult> ReadAsync(
        RdfReadRequest request,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var budget = request.Budget ?? new RdfReadBudget(cancellationToken);
        switch (request.Feature)
        {
            case RdfFeature.Device:
                var identity = await RdfIdentification
                    .ReadAsync(request.InputPath, budget)
                    .ConfigureAwait(false);
                return new(new(identity.Device, identity.Catalogs), []);
            case RdfFeature.Graphics:
                var file = await RdfCatalogFile
                    .ReadAsync(request.InputPath, budget)
                    .ConfigureAwait(false);
                var library = RdfGraphicsLibrary.Parse(file);
                return new(new(null, [new(517, "Images", library.Entries.Count)]), [])
                {
                    GraphicsLibrary = library,
                };
            case RdfFeature.Lists when request.Device is { } device:
                return await RdfListLibrary
                    .ReadSavedAsync(request.InputPath, device, budget)
                    .ConfigureAwait(false);
            default:
                return new(
                    null,
                    [
                        new(
                            RdfDiagnosticSeverity.Error,
                            "rdf-feature-unavailable",
                            "This saved compile feature is unavailable in the native RDF reader."
                        ),
                    ]
                );
        }
    }
}
