using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Deifinu.Core.Faceplates;

internal sealed class FaceplateRegistryStore(string root)
{
    private const string MetadataName = "entry.json";
    private const string LegacyChoicesName = "choices.json";
    private const string IndexName = "catalog.json";
    private const string JournalName = "created.json";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string _entryRoot = Path.Combine(root, "entries");
    private readonly string _transaction = Path.Combine(root, ".registry-transaction");

    public string Name => Path.GetFileName(root);
    public string DirectoryPath => root;
    public bool Exists => Directory.Exists(root);

    public FileStream Acquire(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        CheckDirectory(root);
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, ".registry.lock");
        var waited = Stopwatch.StartNew();
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The faceplate registry lock cannot be a filesystem link.");

            try
            {
                return new FileStream(path, FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
            }
            catch (IOException) when (waited.Elapsed < TimeSpan.FromSeconds(10))
            {
                cancellationToken.WaitHandle.WaitOne(30);
            }
        }
    }

    public FaceplateRegistrySnapshot Read()
    {
        CheckDirectory(root);
        CheckDirectory(_entryRoot);
        var indexPath = Path.Combine(root, IndexName);
        var reader = new FaceplateFileReader();
        if (reader.TryRead(root, IndexName, FileShare.Read | FileShare.Delete) is { } bytes)
            return ReadIndexed(reader, bytes);
        try
        {
            // A writer publishes the legacy baseline before moving any entries. Recheck
            // the index before returning an unindexed snapshot during initial migration.
            var entries = ReadLegacyEntries(reader);
            var choices = ReadChoices(reader.TryRead(root, LegacyChoicesName));
            if (!File.Exists(indexPath))
                return new(entries, choices, []);
        }
        catch (IOException) when (File.Exists(indexPath))
        {
            // The baseline may have appeared while legacy loading was in progress.
        }
        reader = new FaceplateFileReader();
        return ReadIndexed(reader, reader.TryRead(root, IndexName, FileShare.Read | FileShare.Delete)
            ?? throw new IOException("The faceplate registry catalog is missing."));
    }

    public void Recover(FaceplateRegistrySnapshot committed)
    {
        CheckDirectory(_transaction);
        if (!Directory.Exists(_transaction))
            return;

        if (new FaceplateFileReader().TryRead(_transaction, JournalName) is { } bytes)
        {
            var hashes = Decode<string[]>(bytes, "registry transaction journal");
            ValidateHashes(hashes);
            var retained = committed.Entries.Select(entry => entry.ContentHash).ToHashSet(StringComparer.Ordinal);
            foreach (var hash in hashes.Where(hash => !retained.Contains(hash)))
            {
                var destination = Path.Combine(_entryRoot, hash);
                DeleteOwnedDirectory(destination);
            }
        }
        DeleteOwnedDirectory(_transaction);
    }

    public void Commit(
        FaceplateRegistrySnapshot current,
        FaceplateRegistrySnapshot updated,
        IReadOnlyList<FaceplateEntry> added,
        CancellationToken cancellationToken
    )
    {
        var index = IndexBytes(updated);
        Preflight(updated, index, added.Select(entry => entry.ContentHash).ToHashSet(StringComparer.Ordinal));
        var indexPath = Path.Combine(root, IndexName);
        var published = false;
        Directory.CreateDirectory(_transaction);
        try
        {
            var hashes = added.Select(entry => entry.ContentHash).ToArray();
            ValidateHashes(hashes);
            Directory.CreateDirectory(_entryRoot);
            foreach (var entry in added)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (Path.Exists(Path.Combine(_entryRoot, entry.ContentHash)))
                    throw new IOException("A new faceplate entry would overwrite an unregistered path.");

                var stage = Path.Combine(_transaction, entry.ContentHash);
                StageEntry(stage, entry, cancellationToken);
            }

            var nextIndex = Path.Combine(_transaction, IndexName);
            Write(nextIndex, index);
            var journal = Path.Combine(_transaction, JournalName);
            var journalStage = journal + ".tmp";
            Write(journalStage, JsonSerializer.SerializeToUtf8Bytes(hashes, Json));

            // Previous-format registries keep their original entries, choice file and XML.
            // Make the previous catalog explicit before new entry paths become visible.
            if (!File.Exists(indexPath))
            {
                var previous = IndexBytes(current);
                Preflight(current, previous, new HashSet<string>(StringComparer.Ordinal));
                var baseline = Path.Combine(_transaction, "baseline.json");
                Write(baseline, previous);
                File.Move(baseline, indexPath);
            }

            File.Move(journalStage, journal);
            foreach (var hash in hashes)
            {
                cancellationToken.ThrowIfCancellationRequested();
                Directory.Move(Path.Combine(_transaction, hash), Path.Combine(_entryRoot, hash));
            }

            cancellationToken.ThrowIfCancellationRequested();
            File.Move(nextIndex, indexPath, overwrite: true);
            published = true;
        }
        finally
        {
            if (published)
            {
                try
                {
                    DeleteOwnedDirectory(_transaction);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    // The commit is already visible. The next writer retries journal cleanup.
                }
            }
            else
            {
                Recover(current);
            }
        }
    }

    internal static byte[] IndexBytes(FaceplateRegistrySnapshot state) =>
        JsonSerializer.SerializeToUtf8Bytes(
            new CatalogIndex(
                1,
                state.Entries.Select(entry => entry.ContentHash).Order(StringComparer.Ordinal).ToArray(),
                JsonSerializer.SerializeToElement(
                    new SortedDictionary<string, string>(
                        state.Choices.ToDictionary(choice => choice.Key, choice => choice.Value),
                        StringComparer.Ordinal
                    ),
                    Json
                ),
                OrderEvidence(state.Evidence),
                state.Entries.Any(entry => entry.Warnings.Count > 0)
                    ? state.Entries.Where(entry => entry.Warnings.Count > 0)
                        .OrderBy(entry => entry.ContentHash, StringComparer.Ordinal)
                        .ToDictionary(entry => entry.ContentHash, entry => entry.Warnings.ToArray(), StringComparer.Ordinal)
                    : null
            ),
            Json
        );

    internal static FaceplateDependencyEvidence[] OrderEvidence(
        IReadOnlyList<FaceplateDependencyEvidence> evidence
    ) => evidence.OrderBy(item => item.DefinitionHash, StringComparer.Ordinal)
        .ThenBy(item => item.SourceSnapshot, StringComparer.Ordinal)
        .ToArray();

    internal static void ValidateEvidence(
        IReadOnlyList<FaceplateDependencyEvidence> evidence,
        IReadOnlySet<string> registeredHashes
    )
    {
        var keys = new HashSet<(string, string)>();
        foreach (var item in evidence)
        {
            if (item is null
                || !registeredHashes.Contains(item.DefinitionHash)
                || string.IsNullOrWhiteSpace(item.SourceSnapshot)
                || item.Dependencies is null
                || !keys.Add((item.DefinitionHash, item.SourceSnapshot)))
            {
                throw new IOException("Invalid or ambiguous faceplate registry dependency evidence.");
            }

            var references = new HashSet<FaceplateDependencyReference>();
            foreach (var dependency in item.Dependencies)
            {
                if (dependency is null
                    || !FaceplateDependencyFingerprint.IsDigest(dependency.Sha256)
                    || dependency.Reference is not { } reference
                    || !Enum.IsDefined(reference.Kind)
                    || !references.Add(reference))
                {
                    throw new IOException("Invalid or ambiguous faceplate registry dependency evidence.");
                }
            }
        }
    }

    private FaceplateRegistrySnapshot ReadIndexed(FaceplateFileReader reader, ReadOnlyMemory<byte> bytes)
    {
        var index = Decode<CatalogIndex>(bytes, "registry catalog");
        if (index.FormatVersion != 1 || index.Entries is null || index.Evidence is null)
            throw new IOException("Unsupported faceplate registry catalog version.");
        ValidateHashes(index.Entries);
        var hashes = index.Entries.ToHashSet(StringComparer.Ordinal);
        ValidateEvidence(index.Evidence, hashes);
        if (index.Warnings is not null && !hashes.IsSupersetOf(index.Warnings.Keys))
            throw new IOException("Faceplate registry warning does not match an entry.");
        var entries = Array.AsReadOnly(index.Entries.Select(hash =>
        {
            var entry = ReadEntry(reader, hash);
            if (index.Warnings is null || !index.Warnings.TryGetValue(hash, out var warnings))
                return entry;
            if (warnings is null || warnings.Any(issue =>
                issue is null || !issue.IsSimulationWarning || issue.ContainedType != entry.ContainedType
                || string.IsNullOrWhiteSpace(issue.Path) || string.IsNullOrWhiteSpace(issue.Message)))
                throw new IOException("Invalid faceplate registry warning.");
            return entry with { Warnings = Array.AsReadOnly(warnings) };
        }).ToArray());
        var choices = ParseChoices(index.Choices);
        foreach (var (token, hash) in choices)
        {
            if (FaceplateResolution.Find(entries, token, hash).Entry is null)
                throw new IOException("Faceplate registry choice does not match an entry.");
        }
        return new(entries, choices, Array.AsReadOnly(index.Evidence));
    }

    private IReadOnlyList<FaceplateEntry> ReadLegacyEntries(FaceplateFileReader reader)
    {
        if (!Directory.Exists(_entryRoot))
            return [];

        return Array.AsReadOnly(
            FaceplateFileReader.Directories(new DirectoryInfo(_entryRoot))
                .Where(directory => IsHash(directory.Name))
                .Select(directory => ReadEntry(reader, directory.Name))
                .ToArray()
        );
    }

    private FaceplateEntry ReadEntry(FaceplateFileReader reader, string hash)
    {
        var path = Path.Combine(_entryRoot, hash);
        CheckDirectory(path);
        var metadata = Decode<StorageMetadata>(reader.Read(path, MetadataName), "registry entry metadata");
        if (metadata.FormatVersion != 1)
            throw new IOException("Unsupported faceplate registry entry version.");
        try
        {
            var entry = FaceplatePackage.Read(
                reader,
                path,
                reader.Read(path, FaceplateEntry.DefinitionPath),
                reader.TryRead(path, FaceplatePackage.DecodedPath),
                metadata.VersionGuid,
                requireViewerDefinition: false
            );
            if (hash != entry.ContentHash)
                throw new IOException("Faceplate registry content hash does not match its definition and graphics.");
            return entry;
        }
        catch (JsonException error)
        {
            throw new IOException("A faceplate catalog entry has invalid JSON.", error);
        }
    }

    private static Dictionary<string, string> ReadChoices(ReadOnlyMemory<byte>? bytes)
    {
        if (bytes is null)
            return new(StringComparer.Ordinal);
        return ParseChoices(Decode<JsonElement>(bytes.Value, "registry choices"));
    }

    private static Dictionary<string, string> ParseChoices(JsonElement choices)
    {
        if (choices.ValueKind != JsonValueKind.Object)
            throw new IOException("Faceplate registry choices must be a JSON object.");
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var property in choices.EnumerateObject())
        {
            if (property.Value.ValueKind != JsonValueKind.String
                || !IsHash(property.Value.GetString())
                || !result.TryAdd(property.Name, property.Value.GetString()!))
            {
                throw new IOException("Faceplate registry choices contain an invalid selection.");
            }
        }
        return result;
    }

    private void Preflight(
        FaceplateRegistrySnapshot state,
        byte[] catalogIndex,
        IReadOnlySet<string> added
    )
    {
        var bytesRemaining = FaceplateFileReader.MaximumCatalogBytes;
        var reader = new FaceplateFileReader();
        Debit(catalogIndex.Length, ref bytesRemaining);
        foreach (var entry in state.Entries)
        {
            var metadataLength = added.Contains(entry.ContentHash)
                ? MetadataBytes(entry).Length
                : reader.Read(Path.Combine(_entryRoot, entry.ContentHash), MetadataName).Length;
            Debit(metadataLength, ref bytesRemaining);
            foreach (var file in entry.Files)
                Debit(file.Content.Length, ref bytesRemaining);
        }
    }

    private static void Debit(int size, ref int remaining)
    {
        if (size > FaceplateFileReader.MaximumFileBytes || size > remaining)
            throw new IOException("Faceplate file or catalog exceeds the byte limit.");
        remaining -= size;
    }

    private static void StageEntry(string stage, FaceplateEntry entry, CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(stage);
        Write(Path.Combine(stage, MetadataName), MetadataBytes(entry));
        foreach (var file in entry.Files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var name = Path.GetFullPath(Path.Combine(stage, file.RelativePath));
            if (!Path.GetRelativePath(stage, name).Replace('\\', '/').Equals(file.RelativePath, StringComparison.Ordinal)
                || (file.RelativePath is not (FaceplateEntry.DefinitionPath or FaceplatePackage.DecodedPath)
                    && !file.RelativePath.StartsWith("graphics/", StringComparison.Ordinal)))
            {
                throw new IOException("Faceplate registry entry has an unsafe path.");
            }

            Directory.CreateDirectory(Path.GetDirectoryName(name)!);
            Write(name, file.Content.Span);
        }
    }

    private static void Write(string path, ReadOnlySpan<byte> bytes)
    {
        using var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write);
        stream.Write(bytes);
        stream.Flush(flushToDisk: true);
    }

    private static byte[] MetadataBytes(FaceplateEntry entry) =>
        JsonSerializer.SerializeToUtf8Bytes(new StorageMetadata(1, entry.VersionGuid), Json);

    private static T Decode<T>(ReadOnlyMemory<byte> bytes, string context)
    {
        try
        {
            using var document = FaceplatePackage.Parse(bytes);
            return document.RootElement.Deserialize<T>(Json)
                ?? throw new IOException("Invalid faceplate " + context + ".");
        }
        catch (JsonException error)
        {
            throw new IOException("Invalid faceplate " + context + ".", error);
        }
    }

    private static void ValidateHashes(string[] hashes)
    {
        if (!hashes.All(IsHash) || hashes.Distinct(StringComparer.Ordinal).Count() != hashes.Length)
            throw new IOException("Faceplate registry contains invalid or duplicate content hashes.");
    }

    private static bool IsHash(string? value) =>
        value is { Length: 64 } && value.All(char.IsAsciiHexDigitLower);

    private static void DeleteOwnedDirectory(string path)
    {
        CheckDirectory(path);
        if (Directory.Exists(path))
            Directory.Delete(path, recursive: true);
    }

    private static void CheckDirectory(string path)
    {
        if (Path.Exists(path)
            && (!Directory.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0))
        {
            throw new IOException("Faceplate registry storage paths must be regular directories.");
        }
    }

    private sealed record CatalogIndex(
        int FormatVersion,
        string[] Entries,
        JsonElement Choices,
        FaceplateDependencyEvidence[] Evidence,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        Dictionary<string, FaceplateDiagnostic[]>? Warnings = null
    );

    private sealed record StorageMetadata(int FormatVersion, Guid? VersionGuid);
}
