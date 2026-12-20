using System.Security.Cryptography;
using System.Text.Json;

namespace Deifinu.Core.Editor;

internal sealed record EditorProjectUndo(
    IReadOnlyList<EditorProjectChange> Changes,
    IReadOnlyList<EditorProjectGuard> Guards
);

/// <summary>Persists inverse batches with the edits they undo, using the project writer lock.</summary>
internal static class EditorProjectHistory
{
    public const string RelativePath = ".editor/history.json";

    private const int Version = 1;
    private const int StepLimit = 50;
    private const int ByteLimit = 64 * 1024 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
    };

    public static EditorProjectChange Record(
        EditorProject project,
        IReadOnlyList<EditorProjectChange> changes,
        IReadOnlyList<EditorProjectGuard>? guards = null
    )
    {
        var (original, steps) = Load(project);
        var step = new UndoStep(
            changes
                .Select(change => new UndoFile(change.Path, change.Before, Stamp(change.After)))
                .ToArray(),
            guards?.Select(guard => new UndoGuard(guard.Path, Stamp(guard.Expected))).ToArray()
                ?? []
        );
        if (!IsValid(step))
        {
            throw new EditorProjectException("undo_history_invalid", "The undo batch is invalid.");
        }

        steps.Add(step);
        var size = 64 + steps.Sum(SizeBound);
        while (steps.Count > 1 && (steps.Count > StepLimit || size > ByteLimit))
        {
            size -= SizeBound(steps[0]);
            steps.RemoveAt(0);
        }
        if (size > ByteLimit)
        {
            throw new EditorProjectException(
                "undo_history_limit",
                "The edit is too large to retain in the project undo history. Split it into smaller batches."
            );
        }

        return new(RelativePath, original, Serialize(steps));
    }

    public static EditorProjectUndo PrepareUndo(EditorProject project)
    {
        var (original, steps) = Load(project);
        if (steps.Count == 0)
        {
            throw new EditorProjectException(
                "nothing_to_undo",
                "There are no saved edits to undo."
            );
        }

        var step = steps[^1];
        var inverse = step
            .Changes.Select(change => new EditorProjectChange(
                change.Path,
                ReadVersion(project, change.Path, change.After),
                change.Before
            ))
            .ToList();
        var guards = step
            .Guards.Select(guard => new EditorProjectGuard(
                guard.Path,
                ReadVersion(project, guard.Path, guard.Expected)
            ))
            .ToArray();
        steps.RemoveAt(steps.Count - 1);
        inverse.Add(new(RelativePath, original, steps.Count == 0 ? null : Serialize(steps)));
        return new(inverse, guards);
    }

    private static (byte[]? Original, List<UndoStep> Steps) Load(EditorProject project)
    {
        using var file = OpenIfPresent(project.Resolve(RelativePath));
        if (file is null)
        {
            return (null, []);
        }
        var length = file.Length;
        if (length > ByteLimit)
        {
            throw InvalidHistory();
        }

        var bytes = ReadBytes(file, (int)length);
        try
        {
            var history = JsonSerializer.Deserialize<HistoryDocument>(bytes, Json);
            if (
                history is not { Version: Version, Steps.Count: > 0 and <= StepLimit }
                || !history.Steps.All(IsValid)
            )
            {
                throw InvalidHistory();
            }
            return (bytes, history.Steps);
        }
        catch (JsonException)
        {
            throw InvalidHistory();
        }
    }

    private static bool IsValid(UndoStep? step)
    {
        if (step is not { Changes.Length: > 0, Guards: not null })
        {
            return false;
        }

        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return step.Changes.All(change =>
                change is not null
                && RegisterPath(change.Path)
                && (change.Before is not null || change.After is not null)
                && IsStampOrAbsent(change.After)
            )
            && step.Guards.All(guard =>
                guard is not null && RegisterPath(guard.Path) && IsStampOrAbsent(guard.Expected)
            );

        bool RegisterPath(string? path) =>
            !string.IsNullOrEmpty(path)
            && (
                path == ".editor/project.json"
                || (
                    !path.Equals(".editor", StringComparison.OrdinalIgnoreCase)
                    && !path.StartsWith(".editor/", StringComparison.OrdinalIgnoreCase)
                )
            )
            && paths.Add(path);
    }

    private static long SizeBound(UndoStep step) =>
        64
        + step.Changes.Sum(file =>
            160 + 6L * file.Path.Length + 4L * (((file.Before?.LongLength ?? 0) + 2) / 3)
        )
        + step.Guards.Sum(guard => 160 + 6L * guard.Path.Length);

    private static byte[] Serialize(List<UndoStep> steps) =>
        JsonSerializer.SerializeToUtf8Bytes(new HistoryDocument(Version, steps), Json);

    private static byte[]? ReadVersion(EditorProject project, string path, FileStamp? expected)
    {
        using var file = OpenIfPresent(project.Resolve(path));
        if (file is null && expected is null)
        {
            return null;
        }
        if (file is not null && expected is not null && file.Length == expected.Length)
        {
            var bytes = ReadBytes(file, expected.Length);
            if (Hash(bytes).Equals(expected.Hash, StringComparison.OrdinalIgnoreCase))
            {
                return bytes;
            }
        }
        throw new EditorProjectException(
            "undo_conflict",
            $"Cannot undo because this project file changed after the edit: {path}."
        );
    }

    private static FileStream? OpenIfPresent(string path)
    {
        try
        {
            return File.OpenRead(path);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    private static byte[] ReadBytes(FileStream file, int length)
    {
        var bytes = new byte[length];
        file.ReadExactly(bytes);
        return bytes;
    }

    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

    private static FileStamp? Stamp(byte[]? bytes) =>
        bytes is null ? null : new FileStamp(Hash(bytes), bytes.Length);

    private static bool IsStampOrAbsent(FileStamp? stamp) =>
        stamp is null
        || stamp is { Length: >= 0, Hash.Length: 64 } && stamp.Hash.All(Uri.IsHexDigit);

    private static EditorProjectException InvalidHistory() =>
        new("undo_history_invalid", "The saved project undo history is invalid.");

    private sealed record HistoryDocument(int Version, List<UndoStep> Steps);

    private sealed record UndoStep(UndoFile[] Changes, UndoGuard[] Guards);

    private sealed record UndoFile(string Path, byte[]? Before, FileStamp? After);

    private sealed record UndoGuard(string Path, FileStamp? Expected);

    private sealed record FileStamp(string Hash, int Length);
}
