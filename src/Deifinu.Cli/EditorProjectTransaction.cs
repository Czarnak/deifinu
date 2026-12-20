using System.Security.Cryptography;
using System.Text.Json;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

internal sealed record EditorProjectChange(string Path, byte[] Before, byte[] After);

internal sealed record EditorProjectGuard(string Path, byte[] Expected);

/// <summary>Serializes project access and rolls back an interrupted save on the next open.</summary>
internal sealed class EditorProjectTransaction : IDisposable
{
    private const string EditorDirectory = ".editor";
    private const string TransactionDirectory = EditorDirectory + "/transaction";
    private const string PreparingJournal = "preparing.json";
    private const string PendingJournal = "pending.json";
    private const string CommittedJournal = "committed.json";

    private readonly string _root;
    private readonly FileStream _lock;

    private EditorProjectTransaction(string root, FileStream writerLock)
    {
        _root = root;
        _lock = writerLock;
    }

    public static EditorProjectTransaction Open(string root)
    {
        Directory.CreateDirectory(EditorProjectPaths.Resolve(root, EditorDirectory));
        var path = EditorProjectPaths.Resolve(root, EditorDirectory + "/write.lock");
        FileStream writerLock;
        try
        {
            writerLock = File.Open(
                path,
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None
            );
        }
        catch (IOException exception) when ((exception.HResult & 0xFFFF) is 32 or 33)
        {
            throw new IOException(
                "The project is in use by another Deifinu command. Try again when it finishes.",
                exception
            );
        }

        var transaction = new EditorProjectTransaction(root, writerLock);
        try
        {
            transaction.Recover();
            return transaction;
        }
        catch
        {
            transaction.Dispose();
            throw;
        }
    }

    public void Commit(
        IReadOnlyList<EditorProjectChange> changes,
        IReadOnlyList<EditorProjectGuard>? guards = null
    )
    {
        if (changes.Count == 0)
        {
            return;
        }

        var items = changes
            .Select(change => new JournalItem(change.Path, Hash(change.Before), Hash(change.After)))
            .ToArray();
        var paths = ResolveTargets(items);
        var guarded = (guards ?? [])
            .Select(guard =>
            {
                if (!guard.Path.StartsWith("source/", StringComparison.Ordinal))
                {
                    throw new InvalidDataException(
                        "A save guard must refer to a captured source file."
                    );
                }

                return (
                    guard.Path,
                    Target: EditorProjectPaths.Resolve(_root, guard.Path),
                    Hash: Hash(guard.Expected)
                );
            })
            .ToArray();
        for (var index = 0; index < items.Length; index++)
        {
            using var current = OpenVersion(
                paths[index],
                items[index].Path,
                items[index].BeforeHash
            );
        }

        foreach (var guard in guarded)
        {
            using var current = OpenVersion(guard.Target, guard.Path, guard.Hash, FileShare.Read);
        }

        Directory.CreateDirectory(EditorProjectPaths.Resolve(_root, TransactionDirectory));
        try
        {
            for (var index = 0; index < changes.Count; index++)
            {
                WriteDurable(Staged(index), changes[index].After);
            }

            var pending = JournalPath(PendingJournal);
            var preparing = JournalPath(PreparingJournal);
            WriteDurable(preparing, JsonSerializer.SerializeToUtf8Bytes(items));
            File.Move(preparing, pending);

            for (var index = 0; index < items.Length; index++)
            {
                // Allow our atomic replacement while preventing an in-place write to the open file.
                using var current = OpenVersion(
                    paths[index],
                    items[index].Path,
                    items[index].BeforeHash
                );
                File.Replace(Staged(index), paths[index], Before(index));
                if (
                    !items[index]
                        .BeforeHash.Equals(HashFile(Before(index)), StringComparison.Ordinal)
                )
                {
                    throw ChangedExternally(items[index].Path);
                }
            }

            // Hold the checked outputs and unchanged inputs through the commit point.
            var guardedFiles = new List<FileStream>(items.Length + guarded.Length);
            try
            {
                for (var index = 0; index < items.Length; index++)
                {
                    var item = items[index];
                    guardedFiles.Add(
                        OpenVersion(paths[index], item.Path, item.AfterHash, FileShare.Read)
                    );
                }

                foreach (var guard in guarded)
                {
                    guardedFiles.Add(
                        OpenVersion(guard.Target, guard.Path, guard.Hash, FileShare.Read)
                    );
                }

                File.Move(pending, JournalPath(CommittedJournal));
            }
            finally
            {
                foreach (var guardedFile in guardedFiles)
                {
                    guardedFile.Dispose();
                }
            }
        }
        catch (Exception writeError) when (IsFileError(writeError))
        {
            try
            {
                Recover();
            }
            catch (Exception recoveryError) when (IsFileError(recoveryError))
            {
                throw new IOException(
                    $"The save was interrupted and recovery is incomplete. {recoveryError.Message}",
                    new AggregateException(writeError, recoveryError)
                );
            }

            throw;
        }

        try
        {
            ClearTransactionDirectory();
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            // The journal is committed. A later open can remove any remaining staged files.
        }
    }

    private void Recover()
    {
        var transaction = EditorProjectPaths.Resolve(_root, TransactionDirectory);
        if (!Directory.Exists(transaction))
        {
            return;
        }

        var pending = JournalPath(PendingJournal);
        if (File.Exists(pending))
        {
            var items = ReadJournal(pending);
            var targets = ResolveTargets(items);
            var conflicts = new List<string>();
            for (var index = items.Length - 1; index >= 0; index--)
            {
                try
                {
                    if (Restore(index, targets[index], items[index]))
                    {
                        continue;
                    }
                }
                catch (Exception exception) when (IsFileError(exception))
                {
                    // Finish recovering unrelated entries even if this one is still locked or changed.
                }

                conflicts.Add(items[index].Path);
            }

            if (conflicts.Count > 0)
            {
                throw new IOException(
                    $"Could not safely recover these files: {string.Join(", ", conflicts)}. The recovery journal is still present."
                );
            }

            File.Delete(pending);
        }

        ClearTransactionDirectory();
    }

    private bool Restore(int index, string target, JournalItem item)
    {
        var previous = Before(index);
        var staged = Staged(index);
        var previousHash = HashIfPresent(previous);
        if (previousHash is null)
        {
            // Without a preimage, a consumed staged file may have already been replaced.
            return File.Exists(staged) || HashIfPresent(target) == item.BeforeHash;
        }

        var current = HashIfPresent(target);
        var restoring = JournalPath($"{index}.restore");
        var displaced = JournalPath($"{index}.displaced");
        var displacedHash = HashIfPresent(displaced);
        if (displacedHash is not null && displacedHash != item.AfterHash)
        {
            if (current == previousHash && !File.Exists(JournalPath($"{index}.external")))
            {
                RestoreDisplaced(index, target, item, previousHash, restoring, displaced);
            }

            return false;
        }

        if (current == previousHash)
        {
            return true;
        }

        var replacementFailedAfterBackup =
            current is null
            && (File.Exists(staged) || (displacedHash == item.AfterHash && File.Exists(restoring)));
        if (!replacementFailedAfterBackup && current != item.AfterHash)
        {
            return false;
        }

        // Keep the preimage until rollback finishes, so an interrupted rollback can be retried.
        File.Delete(restoring);
        File.Copy(previous, restoring);
        if (replacementFailedAfterBackup)
        {
            File.Move(restoring, target);
        }
        else
        {
            using (OpenVersion(target, item.Path, item.AfterHash))
            {
                File.Replace(restoring, target, displaced);
            }

            if (HashFile(displaced) != item.AfterHash)
            {
                RestoreDisplaced(index, target, item, previousHash, restoring, displaced);
                return false;
            }
        }

        return true;
    }

    private void RestoreDisplaced(
        int index,
        string target,
        JournalItem item,
        string previousHash,
        string restoring,
        string displaced
    )
    {
        // A program outside Deifinu replaced the path while rollback was starting.
        // Put its version back and leave both recovery copies for manual review.
        File.Delete(restoring);
        File.Copy(displaced, restoring);
        using var file = OpenVersion(target, item.Path, previousHash);
        File.Replace(restoring, target, JournalPath($"{index}.external"));
    }

    private static FileStream OpenVersion(
        string path,
        string relative,
        string expectedHash,
        FileShare sharing = FileShare.Read | FileShare.Delete
    )
    {
        var stream = File.Open(path, FileMode.Open, FileAccess.Read, sharing);
        try
        {
            if (Convert.ToHexString(SHA256.HashData(stream)) != expectedHash)
            {
                throw ChangedExternally(relative);
            }

            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    private string[] ResolveTargets(IReadOnlyList<JournalItem> items)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        IReadOnlyList<string>? viewPaths = null;
        return items
            .Select(item =>
            {
                if (
                    item?.Path is not { } path
                    || path.Equals(".editor", StringComparison.OrdinalIgnoreCase)
                    || path.StartsWith(".editor/", StringComparison.OrdinalIgnoreCase)
                    || !(
                        path == "bundle.json"
                        || path.StartsWith("source/", StringComparison.Ordinal)
                        || path.StartsWith("screens/", StringComparison.Ordinal)
                        || path.StartsWith("reports/", StringComparison.Ordinal)
                        || (viewPaths ??= EditorProject.ViewPaths(_root)).Contains(
                            path,
                            StringComparer.Ordinal
                        )
                    )
                )
                {
                    throw new InvalidDataException(
                        "A save entry must refer to a viewer or source file in the project."
                    );
                }

                var target = EditorProjectPaths.Resolve(_root, path);
                if (!seen.Add(target))
                {
                    throw new InvalidDataException(
                        $"The project save contains a duplicate path: {path}."
                    );
                }

                return target;
            })
            .ToArray();
    }

    private static JournalItem[] ReadJournal(string path)
    {
        using var stream = File.OpenRead(path);
        var items = JsonSerializer.Deserialize<JournalItem[]>(stream);
        if (
            items is not { Length: > 0 }
            || items.Any(item =>
                item is null || !IsHash(item.BeforeHash) || !IsHash(item.AfterHash)
            )
        )
        {
            throw new InvalidDataException(
                "The editor could not read the interrupted save journal."
            );
        }

        return items;
    }

    private void ClearTransactionDirectory()
    {
        var directory = EditorProjectPaths.Resolve(_root, TransactionDirectory);
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            var name = Path.GetFileName(entry);
            var extension = Path.GetExtension(name);
            var isStageFile =
                (extension is ".stage" or ".before" or ".restore" or ".displaced" or ".external")
                && int.TryParse(Path.GetFileNameWithoutExtension(name), out var index)
                && index >= 0;
            if (name is not (PreparingJournal or CommittedJournal) && !isStageFile)
            {
                throw new IOException(
                    "The editor found an unexpected file in its transaction directory."
                );
            }

            File.Delete(JournalPath(name));
        }

        Directory.Delete(directory);
    }

    private string JournalPath(string name) =>
        EditorProjectPaths.Resolve(_root, TransactionDirectory + "/" + name);

    private string Staged(int index) => JournalPath($"{index}.stage");

    private string Before(int index) => JournalPath($"{index}.before");

    private static void WriteDurable(string path, byte[] bytes)
    {
        using var stream = File.Open(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        stream.Write(bytes);
        stream.Flush(flushToDisk: true);
    }

    private static string? HashIfPresent(string path)
    {
        try
        {
            return HashFile(path);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
    }

    private static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream));
    }

    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

    private static bool IsHash(string? value) =>
        value is { Length: 64 } && value.All(Uri.IsHexDigit);

    private static IOException ChangedExternally(string path) =>
        new(
            $"The project file changed while preparing the save: {path}. Read it again before editing."
        );

    // Keep the marker path in place so another process cannot acquire a different file for the same lock.
    public void Dispose() => _lock.Dispose();

    private sealed record JournalItem(string Path, string BeforeHash, string AfterHash);
}
