using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal sealed class CompiledRdfAdapter(IRdfReader reader)
{
    internal const string UnavailableMessage =
        "Native RDF support for saved compile workflows is unavailable in this build.";

#if DEIFINU_NATIVE_RDF
    internal static bool NativeBuild => true;
#else
    internal static bool NativeBuild => false;
#endif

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

    internal static void RequireLegacyReader()
    {
        if (NativeBuild)
        {
            throw new InvalidDataException(UnavailableMessage);
        }
    }
}
