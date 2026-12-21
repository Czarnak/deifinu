using System.Diagnostics;

namespace Deifinu.Rdf;

internal sealed class RdfReadBudget(CancellationToken cancellationToken)
{
    // The seven Saved snapshots used to size these limits had a largest individual
    // graphics library of 21,335,563 bytes and up to 22,765,585 bytes of Stage 1 input.
    internal const int MaxFileBytes = 32 * 1024 * 1024;
    internal const int MaxCumulativeBytes = 128 * 1024 * 1024;
    internal const int MaxStringBytes = 1024 * 1024;
    internal const int MaxTableEntries = 100_000;
    internal const int MaxDepth = 8;
    private static readonly TimeSpan TimeLimit = TimeSpan.FromSeconds(30);
    private const int ReadChunkBytes = 64 * 1024;

    private readonly long startedAt = Stopwatch.GetTimestamp();
    private long bytesReserved;
    internal Action<string, ReadOnlyMemory<byte>>? VerifyRead { get; set; }
    internal Action<string>? VerifyMissing { get; set; }

    internal void Check()
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (Stopwatch.GetElapsedTime(startedAt) >= TimeLimit)
            throw new TimeoutException("RDF reading exceeded the 30-second budget.");
    }

    internal static void CheckFileSize(long length)
    {
        if (length < 0 || length > MaxFileBytes)
            throw new InvalidDataException("RDF input exceeds the 32 MiB file limit.");
    }

    internal static void CheckDepth(int depth)
    {
        if (depth > MaxDepth)
            throw new InvalidDataException("RDF input exceeds the maximum nesting depth.");
    }

    internal async Task<ReadOnlyMemory<byte>> ReadFileAsync(string path, int maximumBytes = MaxFileBytes)
    {
        Check();
        await using var stream = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            bufferSize: ReadChunkBytes,
            FileOptions.Asynchronous | FileOptions.SequentialScan
        );
        var length = stream.Length;
        CheckFileSize(length);
        if (length > maximumBytes)
            throw new InvalidDataException("RDF input exceeds the limit for this file type.");
        if (Interlocked.Add(ref bytesReserved, length) > MaxCumulativeBytes)
            throw new InvalidDataException("RDF input exceeds the 128 MiB cumulative read limit.");

        Check();
        var bytes = GC.AllocateUninitializedArray<byte>((int)length);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var remaining = TimeLimit - Stopwatch.GetElapsedTime(startedAt);
        deadline.CancelAfter(remaining > TimeSpan.Zero ? remaining : TimeSpan.Zero);
        try
        {
            for (var offset = 0; offset < bytes.Length;)
            {
                var count = Math.Min(ReadChunkBytes, bytes.Length - offset);
                await stream.ReadExactlyAsync(bytes.AsMemory(offset, count), deadline.Token).ConfigureAwait(false);
                offset += count;
                Check();
            }
        }
        catch (EndOfStreamException ex)
        {
            throw new InvalidDataException("RDF input changed while it was being read.", ex);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested)
        {
            throw new TimeoutException("RDF reading exceeded the 30-second budget.", ex);
        }

        Check();
        if (stream.Length != length)
            throw new InvalidDataException("RDF input changed while it was being read.");
        VerifyRead?.Invoke(path, bytes);
        Check();
        return bytes;
    }
}
