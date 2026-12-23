using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Rdf;

internal sealed class NativeRdfInputFingerprint(
    Func<IEnumerable<string>> inputs,
    IReadOnlyDictionary<string, NativeRdfInputFingerprint.FileStamp> files,
    string? workspaceRoot = null
)
{
    private const int MaximumFiles = 8_192;
    private const long MaximumBytes = 512L * 1024 * 1024;
    private static readonly StringComparer PathComparer = OperatingSystem.IsWindows()
        ? StringComparer.OrdinalIgnoreCase
        : StringComparer.Ordinal;
    private readonly IReadOnlyDictionary<string, FileStamp> _files = files;
    private bool _observedChange;

    internal static async Task<NativeRdfInputFingerprint> CaptureAsync(
        Func<IEnumerable<string>> inputs,
        CancellationToken cancellationToken
    ) => new(inputs, await ReadAsync(inputs(), cancellationToken).ConfigureAwait(false));

    public static async Task<NativeRdfInputFingerprint> CaptureWorkspaceAsync(
        string workspacePath,
        IReadOnlyList<VciSource> sources,
        CancellationToken cancellationToken
    )
    {
        var root = Path.GetFullPath(workspacePath);
        var canonicalRoot = VciSessionDocument.ResolveDirectoryLinks(root);
        var snapshot = new NativeRdfInputFingerprint(
            WorkspaceInputs,
            await ReadAsync(WorkspaceInputs(), cancellationToken).ConfigureAwait(false),
            canonicalRoot
        );
        if (snapshot._files.Count != sources.Count)
        {
            throw Changed();
        }
        foreach (var source in sources)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var path = Path.GetFullPath(source.Path, canonicalRoot);
            if (
                !snapshot._files.TryGetValue(path, out var stamp)
                || stamp.Length != source.Content.Length
                || stamp.Digest != Convert.ToHexString(SHA256.HashData(source.Content.Span))
            )
            {
                throw Changed();
            }
        }
        return snapshot;

        IEnumerable<string> WorkspaceInputs()
        {
            if (!PathComparer.Equals(canonicalRoot, VciSessionDocument.ResolveDirectoryLinks(root)))
            {
                throw Changed();
            }
            return Directory
                .EnumerateFiles(
                    canonicalRoot,
                    "*",
                    new EnumerationOptions
                    {
                        AttributesToSkip = FileAttributes.ReparsePoint,
                        RecurseSubdirectories = true,
                        MaxRecursionDepth = 64,
                        IgnoreInaccessible = false,
                    }
                )
                .Where(path =>
                    VciWorkspaceReader.IsWorkspaceSource(
                        Path.GetRelativePath(canonicalRoot, path)
                            .Replace(Path.DirectorySeparatorChar, '/')
                    )
                );
        }
    }

    public DateTime GetLastWriteUtc(string relativePath)
    {
        var root = workspaceRoot
            ?? throw new InvalidOperationException("This is not a workspace fingerprint.");
        var path = Path.GetFullPath(relativePath, root);
        return _files.TryGetValue(path, out var stamp) ? stamp.LastWriteUtc : throw Changed();
    }

    internal string SavedContentId(string savedDirectory)
    {
        using var canonical = new MemoryStream();
        using (var writer = new BinaryWriter(canonical, Encoding.UTF8, leaveOpen: true))
        {
            writer.Write("Deifinu Saved resources v1");
            foreach (
                var (relative, digest) in _files
                    .Select(file =>
                        (
                            Relative: Path.GetRelativePath(savedDirectory, file.Key)
                                .Replace('\\', '/'),
                            file.Value.Digest
                        )
                    )
                    .Where(file =>
                        file.Relative != ".."
                        && !file.Relative.StartsWith("../", StringComparison.Ordinal)
                        && !Path.IsPathRooted(file.Relative)
                    )
                    .OrderBy(file => file.Relative, StringComparer.Ordinal)
            )
            {
                writer.Write(relative);
                writer.Write(digest);
            }
        }
        return Convert.ToHexStringLower(
            SHA256.HashData(canonical.GetBuffer().AsSpan(0, (int)canonical.Length))
        );
    }

    internal void VerifyRead(string path, ReadOnlyMemory<byte> bytes)
    {
        if (
            !_files.TryGetValue(Path.GetFullPath(path), out var stamp)
            || stamp.Length != bytes.Length
            || stamp.Digest != Convert.ToHexString(SHA256.HashData(bytes.Span))
        )
        {
            _observedChange = true;
            throw Changed();
        }
    }

    internal void VerifyMissing(string path)
    {
        if (_files.ContainsKey(Path.GetFullPath(path)))
        {
            _observedChange = true;
            throw Changed();
        }
    }

    public async Task VerifyUnchangedAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (_observedChange)
            throw Changed();
        IReadOnlyDictionary<string, FileStamp> current;
        try
        {
            current = await ReadAsync(inputs(), cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception)
            when (exception is IOException or InvalidDataException or UnauthorizedAccessException)
        {
            _observedChange = true;
            throw Changed(exception);
        }
        if (
            current.Count != _files.Count
            || _files.Any(file =>
                !current.TryGetValue(file.Key, out var stamp) || stamp != file.Value
            )
        )
        {
            _observedChange = true;
            throw Changed();
        }
    }

    private static async Task<Dictionary<string, FileStamp>> ReadAsync(
        IEnumerable<string> inputs,
        CancellationToken cancellationToken
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            return await ReadFilesAsync(inputs, deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new TimeoutException(
                "The selected input fingerprints exceeded the 30-second budget."
            );
        }
    }

    private static async Task<Dictionary<string, FileStamp>> ReadFilesAsync(
        IEnumerable<string> inputs,
        CancellationToken cancellationToken
    )
    {
        long remaining = MaximumBytes;
        var files = new Dictionary<string, FileStamp>(PathComparer);
        foreach (var input in inputs)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var path = Path.GetFullPath(input);
            if (files.ContainsKey(path))
            {
                continue;
            }
            if (files.Count == MaximumFiles)
            {
                throw new InvalidDataException("The selected snapshot has too many input files.");
            }
            var file = new FileInfo(path);
            if (
                (file.Attributes & FileAttributes.ReparsePoint) != 0
                || !PathComparer.Equals(
                    file.DirectoryName,
                    VciSessionDocument.ResolveDirectoryLinks(file.DirectoryName!)
                )
            )
            {
                throw new InvalidDataException(
                    "A linked file or directory cannot be a compiled snapshot input."
                );
            }
            var length = file.Length;
            var lastWrite = file.LastWriteTimeUtc;
            using var stream = OpenForFingerprint(path);
            if (length > remaining)
            {
                throw new InvalidDataException(
                    "The selected snapshot exceeds its fingerprint byte limit."
                );
            }
            remaining -= length;
            var digest = await DigestAsync(stream, length, cancellationToken).ConfigureAwait(false);
            file.Refresh();
            if (file.Length != length || file.LastWriteTimeUtc != lastWrite)
            {
                throw Changed();
            }
            files.Add(path, new(length, lastWrite, Convert.ToHexString(digest)));
        }
        cancellationToken.ThrowIfCancellationRequested();
        return files;
    }

    private static FileStream OpenForFingerprint(string path)
    {
        // TIA holds the project file open for writing. Keep hashing it on every
        // verification, without extending writer sharing to RDF or VCI sources.
        var project = NativeRdfSelection.IsProjectFile(path);
        try
        {
            return new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                project ? FileShare.ReadWrite : FileShare.Read,
                bufferSize: 64 * 1024,
                useAsync: true
            );
        }
        catch (IOException ex) when (project && ex.HResult == unchecked((int)0x80070020))
        {
            throw new IOException(
                "The TIA project file is locked. Wait for the operation to finish and retry.",
                ex
            );
        }
    }

    internal static async Task<byte[]> DigestAsync(
        FileStream stream,
        long length,
        CancellationToken cancellationToken
    )
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        using var buffer = MemoryPool<byte>.Shared.Rent(64 * 1024);
        while (length > 0)
        {
            var chunk = buffer.Memory[..(int)Math.Min(length, 64 * 1024)];
            await stream.ReadExactlyAsync(chunk, cancellationToken).ConfigureAwait(false);
            hash.AppendData(chunk.Span);
            length -= chunk.Length;
        }
        return hash.GetHashAndReset();
    }

    private static InvalidDataException Changed(Exception? inner = null) =>
        new(
            "The selected inputs changed while reading. Reopen the workspace and select the Saved compile again.",
            inner
        );

    internal sealed record FileStamp(long Length, DateTime LastWriteUtc, string Digest);
}
