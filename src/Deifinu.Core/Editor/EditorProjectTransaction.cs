using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using static Deifinu.Core.Editor.EditorProjectPaths;

namespace Deifinu.Core.Editor;

// Null represents an absent file. An empty array is an existing zero-byte file.
internal sealed record EditorProjectChange(string Path, byte[]? Before, byte[]? After);

internal sealed record EditorProjectGuard(string Path, byte[]? Expected);

/// <summary>Serializes project access and rolls back an interrupted save on the next open.</summary>
internal sealed class EditorProjectTransaction : IDisposable
{
    private const string EditorDirectory = ".editor";
    private const string TransactionDirectory = EditorDirectory + "/transaction";
    private const string PreparingJournal = "preparing.json";
    private const string PendingJournal = "pending.json";
    private const string CommittedJournal = "committed.json";
    private const string Manifest = "bundle.json";
    private const string BeforeManifest = "manifest.before";
    private const string AfterManifest = "manifest.after";

    private readonly string _root;
    private readonly FileStream _lock;

    private EditorProjectTransaction(string root, FileStream writerLock)
    {
        _root = root;
        _lock = writerLock;
    }

    public static EditorProjectTransaction Open(string root)
    {
        var metadata = EditorProjectPaths.Resolve(root, EditorProject.MetadataFile);
        var recovering = !File.Exists(metadata) && Directory.Exists(
            EditorProjectPaths.Resolve(root, TransactionDirectory)
        );
        if (!recovering)
        {
            Directory.CreateDirectory(EditorProjectPaths.Resolve(root, EditorDirectory));
        }
        var transaction = Acquire(root, recovering ? FileMode.Open : FileMode.OpenOrCreate);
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

    private static EditorProjectTransaction Acquire(string root, FileMode mode)
    {
        var path = EditorProjectPaths.Resolve(root, EditorDirectory + "/write.lock");
        if (mode == FileMode.Open && !File.Exists(path))
        {
            throw new InvalidDataException("The interrupted save is missing its writer lock.");
        }
        try
        {
            return new(root, File.Open(path, mode, FileAccess.ReadWrite, FileShare.None));
        }
        catch (IOException exception) when ((exception.HResult & 0xFFFF) is 32 or 33)
        {
            throw new IOException(
                "The project is in use by another Deifinu command. Try again when it finishes.",
                exception
            );
        }
    }

    // A replacement may stop with project.json in the journal. Never create
    // a lock or run normal journal cleanup in a folder we cannot identify.
    public static void RecoverMissingMetadata(string root)
    {
        if (
            !File.Exists(EditorProjectPaths.Resolve(root, EditorDirectory + "/write.lock"))
            || !File.Exists(EditorProjectPaths.Resolve(root, Manifest))
            || !File.Exists(
                EditorProjectPaths.Resolve(root, TransactionDirectory + "/" + PendingJournal)
            )
        )
        {
            return;
        }

        using var transaction = Acquire(root, FileMode.Open);
        if (!Path.Exists(EditorProjectPaths.Resolve(root, EditorProject.MetadataFile)))
        {
            transaction.Recover();
        }
    }

    public void Commit(
        IReadOnlyList<EditorProjectChange> changes,
        IReadOnlyList<EditorProjectGuard>? guards = null,
        IReadOnlyDictionary<string, string>? snapshotVersions = null,
        Action<string, int>? checkpoint = null
    )
    {
        if (changes.Count == 0)
        {
            return;
        }

        var items = changes
            .Select(change => new JournalItem(change.Path, Hash(change.Before), Hash(change.After)))
            .ToArray();
        if (items.Any(item => item.BeforeHash is null && item.AfterHash is null))
        {
            throw new InvalidDataException("A save entry must change at least one file version.");
        }

        var manifest = changes.FirstOrDefault(change => change.Path == Manifest);
        var existingManifest = new Lazy<byte[]>(() =>
            EditorProject.ReadProjectJsonBytes(EditorProjectPaths.Resolve(_root, Manifest))
        );
        var views = new Lazy<HashSet<string>>(() =>
            manifest is null
                ? ManifestViewPaths(existingManifest.Value)
                : ManifestViewPaths(manifest.Before, manifest.After)
        );
        var paths = ResolveTargets(items, views);
        var guarded = (guards ?? [])
            .Select(guard =>
                (guard.Path,
                    Target: EditorProject.IsFaceplateDefinitionPath(guard.Path)
                        ? EditorProjectPaths.Resolve(_root, guard.Path)
                        : ResolveTarget(guard.Path, views),
                    Hash: Hash(guard.Expected))
            )
            .Concat(
                (snapshotVersions ?? new Dictionary<string, string>()).Select(file =>
                    (
                        Path: file.Key,
                        Target: EditorProjectPaths.Resolve(_root, file.Key),
                        Hash: (string?)file.Value
                    )
                )
            )
            .ToArray();
        for (var index = 0; index < items.Length; index++)
        {
            using var current = VerifyVersion(
                paths[index],
                items[index].Path,
                items[index].BeforeHash
            );
        }

        foreach (var guard in guarded)
        {
            using var current = VerifyVersion(guard.Target, guard.Path, guard.Hash, FileShare.Read);
        }

        Directory.CreateDirectory(EditorProjectPaths.Resolve(_root, TransactionDirectory));
        try
        {
            for (var index = 0; index < changes.Count; index++)
            {
                if (changes[index].After is { } next)
                {
                    WriteDurable(Staged(index), next);
                }
            }

            // Keep the manifests that authorize custom paths through an interrupted rollback.
            if (existingManifest.IsValueCreated)
            {
                var bytes = existingManifest.Value;
                WriteDurable(JournalPath(BeforeManifest), bytes);
                items[0] = items[0] with { UnchangedManifestHash = Hash(bytes) };
            }
            else if (views.IsValueCreated && manifest is not null)
            {
                if (manifest.Before is { } before)
                {
                    WriteDurable(JournalPath(BeforeManifest), before);
                }

                if (manifest.After is { } after)
                {
                    WriteDurable(JournalPath(AfterManifest), after);
                }
            }

            var pending = JournalPath(PendingJournal);
            var preparing = JournalPath(PreparingJournal);
            WriteDurable(preparing, JsonSerializer.SerializeToUtf8Bytes(items));
            // Observe the durable marker and completed write count for deterministic interruption tests.
            checkpoint?.Invoke(PreparingJournal, 0);
            File.Move(preparing, pending);
            checkpoint?.Invoke(PendingJournal, 0);

            for (var index = 0; index < items.Length; index++)
            {
                Apply(index, EditorProjectPaths.Resolve(_root, items[index].Path), items[index]);
                checkpoint?.Invoke(PendingJournal, index + 1);
            }

            // Hold the checked outputs and unchanged inputs through the commit point.
            var checkedFiles = paths
                .Zip(items, (target, item) => (item.Path, Target: target, Hash: item.AfterHash))
                .Concat(guarded)
                .ToArray();
            var readHandles = new List<FileStream>(checkedFiles.Length);
            try
            {
                foreach (var file in checkedFiles)
                {
                    if (file.Hash is { } hash)
                    {
                        readHandles.Add(OpenVersion(file.Target, file.Path, hash, FileShare.Read));
                    }
                }

                // There is no open handle for an absent file. Check absence at the commit point.
                foreach (var file in checkedFiles)
                {
                    if (file.Hash is null)
                    {
                        VerifyAbsent(file.Target, file.Path);
                    }
                }

                File.Move(pending, JournalPath(CommittedJournal));
            }
            finally
            {
                foreach (var handle in readHandles)
                {
                    handle.Dispose();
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

        checkpoint?.Invoke(CommittedJournal, items.Length);
        try
        {
            ClearTransactionDirectory();
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            // The journal is committed. A later open can remove any remaining staged files.
        }
    }

    private void Apply(int index, string target, JournalItem item)
    {
        // Allow our atomic replacement while preventing in-place writes to the open file.
        using var current = VerifyVersion(target, item.Path, item.BeforeHash);
        if (item.BeforeHash is null)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Move(Staged(index), EditorProjectPaths.Resolve(_root, item.Path));
            return;
        }

        if (item.AfterHash is null)
        {
            File.Move(target, Before(index));
        }
        else
        {
            File.Replace(Staged(index), target, Before(index));
        }

        if (HashFile(Before(index)) != item.BeforeHash)
        {
            throw ChangedExternally(item.Path);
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
        var requireMetadata = !File.Exists(EditorProjectPaths.Resolve(_root, EditorProject.MetadataFile));
        if (requireMetadata && !File.Exists(pending))
        {
            return;
        }
        if (File.Exists(pending))
        {
            var items = ReadJournal(pending, requireMetadata);
            ResolveTargets(items, new Lazy<HashSet<string>>(() => RecoveryViewPaths(items)));
            if (requireMetadata)
            {
                VerifyMetadataReplacement(items);
            }
            var conflicts = new List<string>();
            for (var index = items.Length - 1; index >= 0; index--)
            {
                try
                {
                    var target = EditorProjectPaths.Resolve(_root, items[index].Path);
                    if (Restore(index, target, items[index]))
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

    private void VerifyMetadataReplacement(JournalItem[] items)
    {
        var index = Array.FindIndex(items, item => item.Path == EditorProject.MetadataFile);
        if (
            index < 0
            || items[index] is not { BeforeHash: { } before, AfterHash: { } after }
            || !File.Exists(EditorProjectPaths.Resolve(_root, Manifest))
            || Path.Exists(EditorProjectPaths.Resolve(_root, EditorProject.MetadataFile))
        )
        {
            throw new InvalidDataException("The interrupted save cannot restore project metadata.");
        }

        var restore = JournalPath($"{index}.restore");
        var displaced = JournalPath($"{index}.displaced");
        ValidateCopy(Before(index), before);
        if (Path.Exists(restore) || Path.Exists(displaced))
        {
            if (Path.Exists(Staged(index)))
            {
                throw new InvalidDataException(
                    "The interrupted metadata replacement is ambiguous."
                );
            }
            ValidateCopy(restore, before);
            ValidateCopy(displaced, after);
        }
        else
        {
            ValidateCopy(Staged(index), after);
        }
        VerifyJournalFiles(items);

        void ValidateCopy(string path, string expected)
        {
            if (!File.Exists(path))
            {
                throw new InvalidDataException("The interrupted save is missing project metadata.");
            }
            var bytes = EditorProject.ReadProjectJsonBytes(path);
            if (Hash(bytes) != expected)
            {
                throw new InvalidDataException("The interrupted save metadata has changed.");
            }
            try
            {
                EditorProject.ValidateMetadata(_root, bytes);
            }
            catch (JsonException exception)
            {
                throw new InvalidDataException(
                    "The interrupted save metadata is invalid.",
                    exception
                );
            }
        }
    }

    // Unknown files or backups not accounted for by this save must survive.
    // Check the whole directory before Restore can remove any entry.
    private void VerifyJournalFiles(JournalItem[] items)
    {
        var directory = EditorProjectPaths.Resolve(_root, TransactionDirectory);
        var manifest = Array.Find(items, item => item.Path == Manifest);
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            var name = Path.GetFileName(entry);
            if (name == PendingJournal)
            {
                continue;
            }
            string? expected = name switch
            {
                BeforeManifest => manifest?.BeforeHash ?? items[0].UnchangedManifestHash,
                AfterManifest => manifest?.AfterHash,
                _ => null,
            };
            if (
                int.TryParse(Path.GetFileNameWithoutExtension(name), out var i)
                && i >= 0
                && i < items.Length
                && name == $"{i}{Path.GetExtension(name)}"
            )
            {
                expected = Path.GetExtension(name) switch
                {
                    ".before" or ".restore" => items[i].BeforeHash,
                    ".stage" or ".displaced" => items[i].AfterHash,
                    _ => null,
                };
            }
            if (expected is not null && File.Exists(entry))
            {
                var hash = HashFile(JournalPath(name));
                if (hash == expected)
                {
                    continue;
                }

                // A previous rollback may have re-established the unpublished
                // state. This marker never authorizes touching the target again.
                if (
                    (uint)i < (uint)items.Length
                    && name == $"{i}.stage"
                    && hash == (items[i].BeforeHash ?? Hash([]))
                    && !Path.Exists(Before(i))
                    && !Path.Exists(JournalPath($"{i}.restore"))
                    && !Path.Exists(JournalPath($"{i}.displaced"))
                )
                {
                    continue;
                }
            }
            throw new InvalidDataException("The interrupted save has unexpected files.");
        }
    }

    private bool Restore(int index, string target, JournalItem item)
    {
        if (item.BeforeHash is null)
        {
            return RestoreCreation(index, target, item.Path, item.AfterHash!);
        }

        var previous = Before(index);
        var staged = Staged(index);
        var previousHash = HashIfPresent(previous);
        if (previousHash is null)
        {
            // A deletion without a moved preimage has not run. A replacement needs its stage.
            if (item.AfterHash is null)
            {
                return true;
            }

            return File.Exists(staged) || HashIfPresent(target) == item.BeforeHash;
        }

        var current = HashIfPresent(target);
        var restoring = JournalPath($"{index}.restore");
        if (item.AfterHash is null)
        {
            if (current is null)
            {
                File.Move(previous, target);
                return true;
            }

            if (current != previousHash)
            {
                return false;
            }

            File.Delete(previous);
            return true;
        }

        var displaced = JournalPath($"{index}.displaced");
        var displacedHash = HashIfPresent(displaced);
        if (displacedHash == item.AfterHash)
        {
            // Only consumption of the restoring file proves success. Never delete it to
            // make a second copy: a crash in between would leave the target missing.
            if (HashIfPresent(restoring) is not { } restoringHash)
            {
                return true;
            }

            if (restoringHash != previousHash || (current is not null && current != previousHash))
            {
                return false;
            }

            if (current is null)
            {
                File.Move(restoring, target);
            }
            else
            {
                File.Delete(restoring);
            }

            return true;
        }

        if (displacedHash is not null)
        {
            if (current == previousHash && !File.Exists(JournalPath($"{index}.external")))
            {
                RestoreDisplaced(index, target, item, previousHash, restoring, displaced);
            }

            return false;
        }

        if (current == previousHash)
        {
            // Return to the unpublished state (stage without backup) in one move. Recovery
            // never applies staged data, and a retry must now leave later writes alone.
            File.Move(previous, staged, overwrite: true);
            return true;
        }

        if (current is null && File.Exists(staged))
        {
            // Replacement stopped after backup. Restoring it also proves completion on retry.
            File.Move(previous, target);
            return true;
        }

        if (current != item.AfterHash)
        {
            return false;
        }

        CopyForRestore(previous, restoring);
        using (OpenVersion(target, item.Path, item.AfterHash))
        {
            File.Replace(restoring, target, displaced);
        }

        if (HashFile(displaced) != item.AfterHash)
        {
            RestoreDisplaced(index, target, item, previousHash, restoring, displaced);
            return false;
        }

        return true;
    }

    private bool RestoreCreation(int index, string target, string relative, string afterHash)
    {
        if (File.Exists(Staged(index)))
        {
            return true;
        }

        var displaced = JournalPath($"{index}.displaced");
        var displacedHash = HashIfPresent(displaced);
        if (displacedHash == afterHash)
        {
            // An earlier attempt already rolled back the creation. Leave any new file alone.
            return true;
        }

        var current = HashIfPresent(target);
        if (displacedHash is not null)
        {
            if (current is null)
            {
                File.Move(displaced, target);
            }

            return false;
        }

        if (current is null)
        {
            // No file to displace. Re-establish the unpublished state for a later retry.
            WriteDurable(Staged(index), []);
            return true;
        }

        if (current != afterHash)
        {
            return false;
        }

        using (OpenVersion(target, relative, afterHash))
        {
            File.Move(target, displaced);
        }

        if (HashFile(displaced) == afterHash)
        {
            return true;
        }

        File.Move(displaced, target);
        return false;
    }

    // Keep the preimage until rollback finishes, so an interrupted rollback can be retried.
    private static void CopyForRestore(string previous, string restoring)
    {
        File.Delete(restoring);
        File.Copy(previous, restoring);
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
        CopyForRestore(displaced, restoring);
        using var file = OpenVersion(target, item.Path, previousHash);
        File.Replace(restoring, target, JournalPath($"{index}.external"));
    }

    private static FileStream? VerifyVersion(
        string path,
        string relative,
        string? expectedHash,
        FileShare sharing = FileShare.Read | FileShare.Delete
    )
    {
        if (expectedHash is not null)
        {
            return OpenVersion(path, relative, expectedHash, sharing);
        }

        VerifyAbsent(path, relative);
        return null;
    }

    private static void VerifyAbsent(string path, string relative)
    {
        try
        {
            File.GetAttributes(path);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return;
        }

        throw ChangedExternally(relative);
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

    private string[] ResolveTargets(
        IReadOnlyList<JournalItem> items,
        Lazy<HashSet<string>> viewPaths
    )
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return items
            .Select(item =>
            {
                var target = ResolveTarget(item.Path, viewPaths);
                if (!seen.Add(target))
                {
                    throw new InvalidDataException(
                        $"The project save contains a duplicate path: {item.Path}."
                    );
                }

                return target;
            })
            .ToArray();
    }

    private string ResolveTarget(string path, Lazy<HashSet<string>> viewPaths)
    {
        if (
            path is Manifest or ".editor/project.json" or EditorProjectHistory.RelativePath
            || (
                !path.Equals(".editor", StringComparison.OrdinalIgnoreCase)
                && !path.StartsWith(".editor/", StringComparison.OrdinalIgnoreCase)
                && (
                    path.StartsWith("source/", StringComparison.Ordinal)
                    || path.StartsWith("screens/", StringComparison.Ordinal)
                    || path.StartsWith("reports/", StringComparison.Ordinal)
                    || path.StartsWith("faceplates/", StringComparison.Ordinal)
                    || viewPaths.Value.Contains(path)
                )
            )
        )
        {
            return EditorProjectPaths.Resolve(_root, path);
        }

        throw new InvalidDataException(
            "A save entry must refer to a viewer, source, or editor state file in the project."
        );
    }

    private HashSet<string> ExistingViewPaths() =>
        EditorProject.ViewPaths(_root).ToHashSet(StringComparer.Ordinal);

    private HashSet<string> RecoveryViewPaths(IReadOnlyList<JournalItem> items)
    {
        var manifest = items.FirstOrDefault(item => item.Path == Manifest);
        if (manifest is null)
        {
            return items[0].UnchangedManifestHash is { } hash
                ? ManifestViewPaths(ReadManifestSnapshot(BeforeManifest, hash))
                : ExistingViewPaths();
        }

        return ManifestViewPaths(
            ReadManifestSnapshot(BeforeManifest, manifest.BeforeHash),
            ReadManifestSnapshot(AfterManifest, manifest.AfterHash)
        );
    }

    private byte[]? ReadManifestSnapshot(string name, string? hash)
    {
        if (hash is null)
        {
            return null;
        }

        var bytes = EditorProject.ReadProjectJsonBytes(JournalPath(name));
        if (Hash(bytes) != hash)
        {
            throw ChangedExternally(Manifest);
        }

        return bytes;
    }

    private static HashSet<string> ManifestViewPaths(params byte[]?[] manifests) =>
        manifests
            .OfType<byte[]>()
            .SelectMany(EditorProject.ViewPaths)
            .ToHashSet(StringComparer.Ordinal);

    private static JournalItem[] ReadJournal(string path, bool requireMetadata)
    {
        using var stream = File.OpenRead(path);
        if (requireMetadata && stream.Length > 16 * 1024 * 1024)
        {
            throw new InvalidDataException("The interrupted save journal is too large.");
        }
        var items = JsonSerializer.Deserialize<JournalItem[]>(stream);
        if (
            items is not { Length: > 0 }
            || items.Any(item =>
                item?.Path is not { Length: > 0 }
                || (item.BeforeHash is null && item.AfterHash is null)
                || (item.BeforeHash is not null && !IsHash(item.BeforeHash))
                || (item.AfterHash is not null && !IsHash(item.AfterHash))
                || (item.UnchangedManifestHash is not null && !IsHash(item.UnchangedManifestHash))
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
            if (
                name
                    is not (PreparingJournal or CommittedJournal or BeforeManifest or AfterManifest)
                && !isStageFile
            )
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
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    private static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream));
    }

    private static string? Hash(byte[]? bytes) =>
        bytes is null ? null : Convert.ToHexString(SHA256.HashData(bytes));

    private static bool IsHash(string? value) =>
        value is { Length: 64 } && value.All(Uri.IsHexDigit);

    private static IOException ChangedExternally(string path) =>
        new(
            $"The project file changed while preparing the save: {path}. Read it again before editing."
        );

    // Keep the marker path in place so another process cannot acquire a different file for the same lock.
    public void Dispose() => _lock.Dispose();

    private sealed record JournalItem(
        [property: JsonRequired] string Path,
        [property: JsonRequired] string? BeforeHash,
        [property: JsonRequired] string? AfterHash,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            string? UnchangedManifestHash = null
    );
}
