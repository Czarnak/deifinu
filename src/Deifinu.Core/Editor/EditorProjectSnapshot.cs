using System.Security.Cryptography;

namespace Deifinu.Core.Editor;

internal sealed record EditorProjectSnapshotFile(string Path, string Version, long Size);

/// <summary>Versioned files visible to one editor. Saves share the CLI's project transaction.</summary>
internal sealed class EditorProjectSnapshot(
    EditorProject project,
    IReadOnlyDictionary<string, EditorProjectSnapshotFile> files
)
{
    public const int MaximumFileSize = 32 * 1024 * 1024;
    public string Root => project.Root;
    public string Name => project.Name;
    public IReadOnlyCollection<EditorProjectSnapshotFile> Files => files.Values.ToArray();

    public static EditorProjectSnapshot Open(string path)
    {
        var root = EditorProject.RequireProjectRoot(path);
        using var transaction = EditorProjectTransaction.Open(root);
        return Capture(EditorProject.Open(root));
    }

    public byte[] Read(string path, string version)
    {
        if (!files.TryGetValue(path, out var file) || file.Version != version)
        {
            throw new EditorProjectException(
                "editor_file_unavailable",
                "That file version does not belong to the open project."
            );
        }

        return Read(file);
    }

    public EditorProjectSnapshot Save(IReadOnlyDictionary<string, byte[]?> pending) =>
        Save(pending, recordHistory: true);

    // The creation baseline already records the original files. The staged
    // adjustment is not an edit that can be undone through project history.
    internal EditorProjectSnapshot SaveIntake(IReadOnlyDictionary<string, byte[]?> pending) =>
        Save(pending, recordHistory: false);

    private EditorProjectSnapshot Save(IReadOnlyDictionary<string, byte[]?> pending, bool recordHistory)
    {
        using var transaction = EditorProjectTransaction.Open(Root);
        CheckSnapshot();

        var modified = EditorProject.Open(Root, pending);
        if (!project.Baseline.SequenceEqual(modified.Baseline))
        {
            throw new InvalidDataException("A save cannot change the original TIA baseline.");
        }

        var originalScreens = project.Screens.Where(screen => !project.IsDraft(screen));
        var modifiedScreens = modified.Screens.ToDictionary(screen => screen.SourcePath);
        if (
            originalScreens.Any(screen =>
                !modifiedScreens.TryGetValue(screen.SourcePath, out var next)
                || next.View.Name != screen.View.Name
            )
        )
        {
            throw new InvalidDataException("Rename or delete an original screen in TIA.");
        }

        var nextFiles = new Dictionary<string, EditorProjectSnapshotFile>(
            files,
            StringComparer.Ordinal
        );
        var allowedPaths = project
            .SourceFiles.Concat(modified.SourceFiles)
            .Where(IsEditableSource)
            .Concat(project.Screens.Select(screen => screen.ViewPath))
            .Concat(
                modified
                    .Screens.Select(screen => screen.ViewPath)
                    .Where(path => path.StartsWith("screens/", StringComparison.Ordinal))
            )
            .Concat(
                EditorProject
                    .ReferencedEntries(modified)
                    .Where(path => path.StartsWith("faceplates/", StringComparison.Ordinal))
            )
            .Append(EditorProject.ManifestFile)
            .Append(EditorProject.MetadataFile)
            .ToHashSet(StringComparer.Ordinal);
        var changes = new List<EditorProjectChange>();
        foreach (var (path, after) in pending)
        {
            if (!allowedPaths.Contains(path))
            {
                throw new InvalidDataException($"'{path}' is not an editable project file.");
            }

            var before = files.TryGetValue(path, out var file) ? Read(file) : null;
            if (after is null)
            {
                if (before is not null)
                {
                    nextFiles.Remove(path);
                    changes.Add(new(path, before, null));
                }
                continue;
            }

            if (after.Length > MaximumFileSize)
            {
                throw FileTooLarge(path);
            }
            if (before is not null && before.AsSpan().SequenceEqual(after))
            {
                continue;
            }

            nextFiles[path] = new(path, Hash(after), after.LongLength);
            changes.Add(new(path, before, after));
        }

        foreach (var path in EditorProject.ReferencedEntries(modified))
        {
            if (!nextFiles.ContainsKey(path))
            {
                throw new InvalidDataException(
                    $"The edited project still refers to missing file '{path}'."
                );
            }
        }

        if (changes.Count > 0)
        {
            var changedPaths = changes
                .Select(change => change.Path)
                .ToHashSet(StringComparer.Ordinal);
            var savedVersions = files
                .Values.Where(file => !changedPaths.Contains(file.Path))
                .ToDictionary(file => file.Path, file => file.Version, StringComparer.Ordinal);
            if (recordHistory)
                changes.Add(EditorProjectHistory.Record(project, changes));
            transaction.Commit(changes, snapshotVersions: savedVersions);
        }

        return new(modified, nextFiles);
    }

    internal static EditorProjectSnapshot Capture(EditorProject project) =>
        new(project, CaptureFiles(project));

    private static Dictionary<string, EditorProjectSnapshotFile> CaptureFiles(EditorProject project)
    {
        var files = new Dictionary<string, EditorProjectSnapshotFile>(StringComparer.Ordinal);
        foreach (var path in project.SnapshotPaths())
        {
            using var stream = File.OpenRead(project.Resolve(path));
            files.Add(path, new(path, Convert.ToHexString(SHA256.HashData(stream)), stream.Length));
        }
        return files;
    }

    // The calling operation already owns the editor transaction for this root.
    internal void RequireImportVersion(string root)
    {
        if (!Root.Equals(root, StringComparison.OrdinalIgnoreCase))
            throw new EditorProjectException(
                "editor_session_unavailable",
                "Open the project folder again before reviewing an import."
            );
        CheckSnapshot("reviewing an import");
    }

    internal void CheckSnapshot(string operation = "saving")
    {
        Dictionary<string, EditorProjectSnapshotFile> current;
        try
        {
            current = CaptureFiles(project);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            throw new EditorProjectException(
                "project_changed",
                $"A project file is missing. Open the folder again before {operation}."
            );
        }

        if (
            files.Count != current.Count
            || files.Any(file =>
                !current.TryGetValue(file.Key, out var entry) || file.Value != entry
            )
        )
        {
            throw new EditorProjectException(
                "project_changed",
                $"The project changed on disk. Open the folder again before {operation}."
            );
        }
    }

    private byte[] Read(EditorProjectSnapshotFile version)
    {
        try
        {
            using var stream = File.OpenRead(project.Resolve(version.Path));
            if (stream.Length != version.Size)
            {
                throw Changed(version.Path);
            }
            if (stream.Length > MaximumFileSize)
            {
                throw FileTooLarge(version.Path);
            }

            var bytes = new byte[stream.Length];
            stream.ReadExactly(bytes);
            return Hash(bytes) == version.Version ? bytes : throw Changed(version.Path);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            throw Changed(version.Path);
        }
    }

    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

    private static bool IsEditableSource(string path) =>
        path.StartsWith(EditorProject.SourcePrefix, StringComparison.Ordinal)
        && (
            path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase)
            || path.EndsWith(".hmi.js", StringComparison.OrdinalIgnoreCase)
        );

    private static EditorProjectException Changed(string path) =>
        new("project_changed", $"'{path}' changed on disk. Open the folder again before editing.");

    internal static EditorProjectException FileTooLarge(string path) =>
        new("editor_file_too_large", $"'{path}' exceeds the 32 MiB editor file limit.");
}
