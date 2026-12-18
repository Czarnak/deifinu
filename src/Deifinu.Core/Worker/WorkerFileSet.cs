using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Deifinu.Core.Worker;

internal sealed record WorkerFile(string Path, string Sha256);

internal static class WorkerFileSet
{
    internal const string ExecutableName = "Deifinu.Worker.exe";

    internal static WorkerFile[] ReadDirectory(string directory, CancellationToken cancellationToken)
    {
        RequireUnlinkedPath(directory);

        var files = new List<WorkerFile>();
        var buffer = new byte[64 * 1024];
        foreach (var file in EnumerateRegularFiles(new DirectoryInfo(directory), cancellationToken))
        {
            var relativePath = Path.GetRelativePath(directory, file.FullName)
                .Replace(Path.DirectorySeparatorChar, '/');
            using var stream = file.OpenRead();
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var bytesRead = stream.Read(buffer);
                if (bytesRead == 0)
                {
                    break;
                }
                hash.AppendData(buffer.AsSpan(0, bytesRead));
            }
            files.Add(
                new WorkerFile(relativePath, Convert.ToHexStringLower(hash.GetHashAndReset()))
            );
        }

        return ValidateAndSort(files);
    }

    internal static WorkerFile[] ReadManifest(string manifestPath, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        RequireUnlinkedPath(manifestPath);
        using var stream = File.OpenRead(manifestPath);
        using var document = JsonDocument.Parse(stream);
        var manifest = document.RootElement;
        if (
            manifest.ValueKind != JsonValueKind.Object
            || !manifest.TryGetProperty("workerVersion", out var version)
            || version.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(version.GetString())
            || !manifest.TryGetProperty("files", out var entries)
            || entries.ValueKind != JsonValueKind.Array
        )
        {
            throw new InvalidDataException("The bundled worker manifest is invalid.");
        }

        var files = new List<WorkerFile>();
        foreach (var entry in entries.EnumerateArray())
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (
                entry.ValueKind != JsonValueKind.Object
                || !entry.TryGetProperty("path", out var path)
                || path.ValueKind != JsonValueKind.String
                || !entry.TryGetProperty("sha256", out var hash)
                || hash.ValueKind != JsonValueKind.String
            )
            {
                throw new InvalidDataException(
                    "The bundled worker manifest has an invalid file entry."
                );
            }

            files.Add(new WorkerFile(path.GetString()!, hash.GetString()!));
        }

        return ValidateAndSort(files);
    }

    internal static string Hash(WorkerFile[] files, CancellationToken cancellationToken)
    {
        using var encoded = new MemoryStream();
        using var writer = new BinaryWriter(encoded, Encoding.UTF8, leaveOpen: true);
        writer.Write(files.Length);
        foreach (var file in files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // BinaryWriter prefixes UTF-8 strings with their byte lengths. The file hash is 32 bytes.
            writer.Write(file.Path);
            writer.Write(Convert.FromHexString(file.Sha256));
        }

        writer.Flush();
        return Convert.ToHexStringLower(SHA256.HashData(encoded.ToArray()));
    }

    internal static IEnumerable<FileInfo> EnumerateRegularFiles(
        DirectoryInfo directory,
        CancellationToken cancellationToken = default
    )
    {
        var pending = new Stack<DirectoryInfo>();
        pending.Push(directory);
        while (pending.TryPop(out var folder))
        {
            cancellationToken.ThrowIfCancellationRequested();
            RequireRegular(folder.FullName, File.GetAttributes(folder.FullName));
            foreach (var entry in folder.EnumerateFileSystemInfos())
            {
                cancellationToken.ThrowIfCancellationRequested();
                RequireRegular(entry.FullName, entry.Attributes);
                if (entry is FileInfo file)
                {
                    yield return file;
                }
                else if (entry is DirectoryInfo subdirectory)
                {
                    pending.Push(subdirectory);
                }
            }
        }
    }

    internal static FileAttributes? GetAttributesIfPresent(string path)
    {
        try
        {
            return File.GetAttributes(path);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    internal static void RequireUnlinkedPath(string path)
    {
        foreach (var ancestor in WalkAncestors(path))
        {
            if (GetAttributesIfPresent(ancestor) is { } attributes)
            {
                RequireRegular(ancestor, attributes);
            }
        }
    }

    internal static bool IsLowerHex(string value, int length) =>
        value.Length == length
        && value.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static WorkerFile[] ValidateAndSort(List<WorkerFile> files)
    {
        var uniquePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in files)
        {
            if (
                file.Path.Contains('\\')
                || file.Path.Contains(':')
                || file.Path.Split('/').Any(part => part is "" or "." or "..")
                || !IsLowerHex(file.Sha256, 64)
                || !uniquePaths.Add(file.Path)
            )
            {
                throw new InvalidDataException(
                    "The worker file set contains an invalid or duplicate entry."
                );
            }
        }

        if (!files.Any(file => file.Path == ExecutableName))
        {
            throw new InvalidDataException($"The worker file set is missing '{ExecutableName}'.");
        }

        return files.OrderBy(file => file.Path, StringComparer.Ordinal).ToArray();
    }

    private static IEnumerable<string> WalkAncestors(string path)
    {
        for (
            string? ancestor = path;
            ancestor is not null;
            ancestor = Path.GetDirectoryName(ancestor)
        )
        {
            yield return ancestor;
        }
    }

    private static void RequireRegular(string path, FileAttributes attributes)
    {
        if ((attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidDataException($"The worker path '{path}' is a filesystem link.");
        }
    }
}
