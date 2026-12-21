using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal sealed class CompiledRdfAdapter(IRdfReader reader)
{
    public async ValueTask<RdfReadResult> ReadAsync(
        RdfReadRequest request,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var result = await reader.ReadAsync(request, cancellationToken).ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();
        return result;
    }
}
