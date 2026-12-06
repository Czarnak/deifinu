using System.Security.Cryptography;

namespace Deifinu.Core.Graphics;

internal sealed class CompiledScreenGraphicCache(Rdf2XmlDecoder decoder)
{
    private const int MaximumCachedScreens = 512;
    private static readonly Lock CacheLock = new();
    private static readonly Dictionary<CacheKey, CompiledGraphicReferences> Entries = [];
    private static readonly Queue<CacheKey> InsertionOrder = [];

    public async Task<CompiledGraphicReferences> ReadAsync(string path, CancellationToken cancellationToken)
    {
        var key = new CacheKey(decoder.ToolPath, decoder.PluginsDirectory, decoder.Version,
            await HashAsync(path, cancellationToken).ConfigureAwait(false));
        lock (CacheLock)
        {
            if (Entries.TryGetValue(key, out var cached))
            {
                return cached;
            }
        }

        using var decoded = await decoder.DecodeAsync(path, cancellationToken).ConfigureAwait(false);
        using var xml = decoded.OpenRead();
        var references = CompiledGraphicReferences.Read(xml);
        // The copied RDF is what the tool actually read, even if a separate compile replaced the source.
        key = key with { Hash = await decoded.GetSourceSha256Async(cancellationToken).ConfigureAwait(false) };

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

    private static async Task<string> HashAsync(string path, CancellationToken cancellationToken)
    {
        await using var rdf = File.OpenRead(path);
        return Convert.ToHexString(await SHA256.HashDataAsync(rdf, cancellationToken).ConfigureAwait(false));
    }

    private readonly record struct CacheKey(string Tool, string Plugins, string Version, string Hash);
}
