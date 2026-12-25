using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using Deifinu.Core.Faceplates;

namespace Deifinu.Core.Vci;

/// <summary>Packages a session bundle as a single browser-readable ZIP archive.</summary>
public static class VciBundleArchive
{
    // Keep these bounds in step with the browser ZIP reader.
    private const int MaximumEntries = 8_192;
    private const long MaximumEntryBytes = 32 * 1024 * 1024;
    private const long MaximumArchiveBytes = 128 * 1024 * 1024;

    public static string Write(
        VciSessionDocument document,
        string outputArchive,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry = null
    ) => WriteWithReport(document, outputArchive, selected, excluded, registry).Path;

    public static (string Path, VciGraphicsReport? Graphics) WriteWithReport(
        VciSessionDocument document,
        string outputArchive,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry,
        VciCompiledGraphicsOptions? compiled = null,
        CancellationToken cancellationToken = default
    )
    {
        var archive = WriteCore(
            document,
            outputArchive,
            selected,
            excluded,
            registry,
            compiled,
            includeReceipt: false,
            cancellationToken
        );
        return (archive.Path, archive.Graphics);
    }

    /// <summary>Returns a SHA-256 receipt for the exact archive bytes published.</summary>
    public static (string Path, VciGraphicsReport? Graphics, string ArchiveSha256) WriteWithReceipt(
        VciSessionDocument document,
        string outputArchive,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry,
        VciCompiledGraphicsOptions? compiled = null,
        CancellationToken cancellationToken = default
    )
    {
        var archive = WriteCore(
            document,
            outputArchive,
            selected,
            excluded,
            registry,
            compiled,
            includeReceipt: true,
            cancellationToken
        );
        return (archive.Path, archive.Graphics, archive.ArchiveSha256!);
    }

    private static (string Path, VciGraphicsReport? Graphics, string? ArchiveSha256) WriteCore(
        VciSessionDocument document,
        string outputArchive,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry,
        VciCompiledGraphicsOptions? compiled,
        bool includeReceipt,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var output = Path.GetFullPath(outputArchive);
        if (
            !string.Equals(
                Path.GetExtension(output),
                ".deifinu",
                StringComparison.OrdinalIgnoreCase
            )
        )
        {
            throw new ArgumentException(
                "Choose a .deifinu file for the ZIP destination.",
                nameof(outputArchive)
            );
        }
        document.ValidateOutput(output, compiled);
        var parent = Path.GetDirectoryName(output)!;
        var stagePath = Path.Combine(parent, $".deifinu-archive-{Guid.NewGuid():N}");
        document.ValidateOutput(stagePath, compiled);
        var stage = Directory.CreateDirectory(stagePath);
        try
        {
            var bundle = document.WriteArchivePayload(stage, selected, excluded, registry, compiled);
            var archive = Path.Combine(stage.FullName, "archive.tmp");
            var archiveSha256 = WriteArchive(bundle, archive, includeReceipt, cancellationToken);
            VerifyAndReleasePayload(bundle, cancellationToken);
            // The stage and destination share a parent volume, and a competing destination wins.
            cancellationToken.ThrowIfCancellationRequested();
            File.Move(archive, output);
            return (output, bundle.Graphics, archiveSha256);
        }
        finally
        {
            stage.Refresh();
            if (
                stage.Exists
                && string.Equals(stage.Parent?.FullName, parent, StringComparison.OrdinalIgnoreCase)
                && (stage.Attributes & FileAttributes.ReparsePoint) == 0
            )
            {
                stage.Delete(recursive: true);
            }
        }
    }

    private static void VerifyAndReleasePayload(VciSessionBundle bundle, CancellationToken token)
    {
        // A locked payload must fail before the ZIP becomes visible. Give a transient
        // Windows reader a short grace period, rechecking the inputs after any wait.
        for (var delay = 25; ; delay *= 2)
        {
            token.ThrowIfCancellationRequested();
            bundle.VerifyCompiledInputs?.Invoke(token).GetAwaiter().GetResult();
            try
            {
                Directory.Delete(bundle.DirectoryPath, recursive: true);
                return;
            }
            catch (IOException error) when (
                OperatingSystem.IsWindows()
                && delay <= 200
                && (error.HResult & 0xFFFF) is 32 or 33
            )
            {
                token.WaitHandle.WaitOne(delay);
            }
        }
    }

    private static string? WriteArchive(
        VciSessionBundle bundle,
        string archivePath,
        bool includeReceipt,
        CancellationToken cancellationToken
    )
    {
        if (bundle.Entries.Count > MaximumEntries)
        {
            throw new IOException("The .deifinu archive cannot contain more than 8,192 entries.");
        }
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long expandedBytes = 0;
        using var destination = new FileStream(
            archivePath,
            FileMode.CreateNew,
            includeReceipt ? FileAccess.ReadWrite : FileAccess.Write
        );
        using (
            var zip = new ZipArchive(
                destination,
                ZipArchiveMode.Create,
                leaveOpen: true,
                Encoding.UTF8
            )
        )
        {
            foreach (var path in bundle.Entries)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!paths.Add(path))
                {
                    throw new IOException($"Multiple files share the same archive path: {path}");
                }
                using var source = File.OpenRead(Path.Combine(bundle.DirectoryPath, path));
                if (source.Length > MaximumEntryBytes)
                {
                    throw new IOException($"A .deifinu archive entry exceeds 32 MiB: {path}");
                }
                expandedBytes += source.Length;
                if (expandedBytes > MaximumArchiveBytes)
                {
                    throw new IOException("The .deifinu archive contents exceed 128 MiB.");
                }
                using var entry = zip.CreateEntry(path, CompressionLevel.Optimal).Open();
                source.CopyTo(entry);
            }
        }
        if (destination.Length > MaximumArchiveBytes)
        {
            throw new IOException("The .deifinu archive file exceeds 128 MiB.");
        }
        if (!includeReceipt)
        {
            return null;
        }

        cancellationToken.ThrowIfCancellationRequested();
        destination.Position = 0;
        return Convert.ToHexStringLower(SHA256.HashData(destination));
    }
}
