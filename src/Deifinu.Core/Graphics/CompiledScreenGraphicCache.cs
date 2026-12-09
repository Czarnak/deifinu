using System.Security.Cryptography;

namespace Deifinu.Core.Graphics;

internal sealed class CompiledScreenGraphicCache(Rdf2XmlDecoder decoder)
{
    private const int MaximumCachedScreens = 512;
    private static readonly Lock CacheLock = new();
    private static readonly Dictionary<CacheKey, CompiledGraphicReferences> Entries = [];
    private static readonly Queue<CacheKey> InsertionOrder = [];

    public async Task<CompiledGraphicReferences> ReadAsync(
        string path,
        int graphicCollectionId,
        CancellationToken cancellationToken
    )
    {
        CacheKey key;
        // Keep the hashed input open without write or delete sharing until the cache decision is made.
        await using (var source = File.OpenRead(path))
        {
            var hash = Convert.ToHexString(
                await SHA256.HashDataAsync(source, cancellationToken).ConfigureAwait(false)
            );
            key = new CacheKey(
                decoder.ToolPath,
                decoder.PluginsDirectory,
                decoder.Version,
                hash,
                graphicCollectionId
            );
            lock (CacheLock)
            {
                if (Entries.TryGetValue(key, out var cached))
                {
                    return cached;
                }
            }
        }

        using var decoded = await decoder
            .DecodeAsync(path, cancellationToken)
            .ConfigureAwait(false);
        using var xml = decoded.OpenRead();
        var references = CompiledGraphicReferences.Read(xml, graphicCollectionId);
        // The copied RDF is what the tool actually read, even if a separate compile replaced the source.
        key = key with
        {
            Hash = await decoded.GetSourceSha256Async(cancellationToken).ConfigureAwait(false),
        };

        lock (CacheLock)
        {
            if (Entries.TryAdd(key, references))
            {
                InsertionOrder.Enqueue(key);
                if (Entries.Count > MaximumCachedScreens)
                {
                    Entries.Remove(InsertionOrder.Dequeue());
                }
            }
        }
        return references;
    }

    private readonly record struct CacheKey(
        string Tool,
        string Plugins,
        string Version,
        string Hash,
        int GraphicCollectionId
    );
}
