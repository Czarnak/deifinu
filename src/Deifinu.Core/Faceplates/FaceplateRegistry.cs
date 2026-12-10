using System.Security.Cryptography;
using System.Text.Json;

namespace Deifinu.Core.Faceplates;

public enum FaceplateResolutionStatus
{
    Resolved,
    Missing,
    Conflict,
}

public sealed record FaceplateResolution(
    FaceplateResolutionStatus Status,
    FaceplateEntry? Entry,
    IReadOnlyList<FaceplateEntry> Candidates
)
{
    internal static FaceplateResolution Find(
        IReadOnlyList<FaceplateEntry> entries,
        string token,
        string? selectedHash
    )
    {
        var matches = entries.Where(entry => entry.ContainedType == token).ToArray();
        if (selectedHash is not null)
        {
            var selected = matches.FirstOrDefault(entry =>
                string.Equals(entry.ContentHash, selectedHash, StringComparison.OrdinalIgnoreCase)
            );
            return selected is null
                ? new(FaceplateResolutionStatus.Missing, null, matches)
                : new(FaceplateResolutionStatus.Resolved, selected, matches);
        }
        return matches.Length switch
        {
            0 => new(FaceplateResolutionStatus.Missing, null, matches),
            1 => new(FaceplateResolutionStatus.Resolved, matches[0], matches),
            _ => new(FaceplateResolutionStatus.Conflict, null, matches),
        };
    }
}

public sealed record FaceplateImportResult(
    int Added,
    int Existing,
    int Conflicts,
    IReadOnlyList<FaceplateDiagnostic> Diagnostics
);

/// <summary>A named local store of immutable faceplate versions, keyed by semantic content hash.</summary>
public sealed class FaceplateRegistry
{
    private const string MetadataName = "entry.json";
    private const string ChoicesName = "choices.json";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly object _gate = new();
    private readonly string _root;
    private readonly string _entryRoot;
    private IReadOnlyList<FaceplateEntry> _entries;
    private Dictionary<string, string> _choices;

    private FaceplateRegistry(string root)
    {
        _root = root;
        _entryRoot = Path.Combine(root, "entries");
        _entries = ReadEntries(_entryRoot);
        _choices = ReadChoices(root);
    }

    public string Name => Path.GetFileName(_root);

    public IReadOnlyList<FaceplateEntry> Entries
    {
        get
        {
            lock (_gate)
            {
                return _entries;
            }
        }
    }

    public static FaceplateRegistry Open(string directory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(directory);
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        if (Path.GetFileName(root).Length == 0 || File.Exists(root))
        {
            throw new ArgumentException(
                "Choose a named folder for the faceplate registry.",
                nameof(directory)
            );
        }
        return new FaceplateRegistry(root);
    }

    public FaceplateResolution Resolve(string containedType, string? contentHash = null)
    {
        lock (_gate)
        {
            return FaceplateResolution.Find(
                _entries,
                containedType,
                contentHash ?? _choices.GetValueOrDefault(containedType)
            );
        }
    }

    public FaceplateImportResult Import(FaceplateCapture capture)
    {
        ArgumentNullException.ThrowIfNull(capture);
        lock (_gate)
        {
            if (capture.Entries.Count > 0)
            {
                Directory.CreateDirectory(_root);
                CheckEntryRoot(_entryRoot);
                Directory.CreateDirectory(_entryRoot);
            }
            var added = 0;
            var existing = 0;
            foreach (var entry in capture.Entries)
            {
                if (TryStore(entry))
                {
                    added++;
                }
                else
                {
                    existing++;
                }
            }
            _entries = ReadEntries(_entryRoot);
            _choices = ReadChoices(_root);
            return new FaceplateImportResult(
                added,
                existing,
                _entries
                    .GroupBy(entry => entry.ContainedType, StringComparer.Ordinal)
                    .Count(group => group.Count() > 1),
                capture.Diagnostics
            );
        }
    }

    public void Select(string containedType, string contentHash)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(containedType);
        ArgumentException.ThrowIfNullOrWhiteSpace(contentHash);
        lock (_gate)
        {
            if (!Directory.Exists(_root))
            {
                throw new ArgumentException(
                    "Faceplate selection does not name an entry in the registry."
                );
            }
            // Serialize changes to the small choice map across registry instances and processes.
            using var choiceLock = new FileStream(
                Path.Combine(_root, ".choices.lock"),
                FileMode.OpenOrCreate,
                FileAccess.Write,
                FileShare.None
            );
            _entries = ReadEntries(_entryRoot);
            var entry = FaceplateResolution.Find(_entries, containedType, contentHash).Entry
                ?? throw new ArgumentException(
                    "Faceplate selection does not name an entry in the registry."
                );
            var choices = ReadChoices(_root);
            choices[containedType] = entry.ContentHash;
            var path = Path.Combine(_root, ChoicesName);
            var staged = Path.Combine(
                _root,
                ".choices-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16))
            );
            try
            {
                using (var stream = new FileStream(staged, FileMode.CreateNew, FileAccess.Write))
                {
                    JsonSerializer.Serialize(stream, choices, Json);
                }
                File.Move(staged, path, overwrite: true);
                _choices = choices;
            }
            finally
            {
                File.Delete(staged);
            }
        }
    }

    private bool TryStore(FaceplateEntry entry)
    {
        var root = Path.GetFullPath(_entryRoot);
        var destination = Path.Combine(root, entry.ContentHash);
        if (Directory.Exists(destination))
        {
            return false;
        }

        var stage = Path.Combine(
            root,
            ".import-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16))
        );
        Directory.CreateDirectory(stage);
        try
        {
            using (
                var metadata = new FileStream(Path.Combine(stage, MetadataName), FileMode.CreateNew)
            )
            {
                JsonSerializer.Serialize(metadata, new StorageMetadata(1, entry.VersionGuid), Json);
            }
            foreach (var file in entry.Files)
            {
                var name = Path.Combine(
                    stage,
                    file.RelativePath.Replace('/', Path.DirectorySeparatorChar)
                );
                Directory.CreateDirectory(Path.GetDirectoryName(name)!);
                using var payload = new FileStream(name, FileMode.CreateNew, FileAccess.Write);
                payload.Write(file.Content.Span);
            }
            if (Path.GetDirectoryName(stage) != root || Path.GetDirectoryName(destination) != root)
            {
                throw new IOException("Registry entry escaped its entry directory.");
            }
            try
            {
                Directory.Move(stage, destination);
                return true;
            }
            catch (IOException) when (Directory.Exists(destination))
            {
                // A concurrent import published the same content before this writer.
                return false;
            }
        }
        finally
        {
            if (Path.GetDirectoryName(stage) == root && Directory.Exists(stage))
            {
                Directory.Delete(stage, recursive: true);
            }
        }
    }

    private static IReadOnlyList<FaceplateEntry> ReadEntries(string directory)
    {
        CheckEntryRoot(directory);
        if (!Directory.Exists(directory))
        {
            return [];
        }
        var reader = new FaceplateFileReader();
        var entries = new List<FaceplateEntry>();
        foreach (var hash in FaceplateFileReader.Directories(new DirectoryInfo(directory)))
        {
            if (!IsHash(hash.Name))
            {
                continue;
            }
            try
            {
                var bytes = reader.Read(hash.FullName, MetadataName);
                var metadata = JsonSerializer.Deserialize<StorageMetadata>(bytes.Span, Json);
                if (metadata?.FormatVersion != 1)
                {
                    throw new IOException("Unsupported faceplate registry entry version.");
                }
                var entry = FaceplatePackage.Read(
                    reader,
                    hash.FullName,
                    reader.Read(hash.FullName, FaceplateEntry.DefinitionPath),
                    reader.TryRead(hash.FullName, FaceplatePackage.DecodedPath),
                    metadata.VersionGuid,
                    requireViewerDefinition: false
                );
                if (hash.Name != entry.ContentHash)
                {
                    throw new IOException(
                        "Faceplate registry content hash does not match its definition and graphics."
                    );
                }
                entries.Add(entry);
            }
            catch (JsonException error)
            {
                throw new IOException("A faceplate catalog entry has invalid JSON.", error);
            }
        }
        return entries.AsReadOnly();
    }

    private static Dictionary<string, string> ReadChoices(string root)
    {
        var bytes = new FaceplateFileReader().TryRead(root, ChoicesName);
        if (bytes is null)
        {
            return new(StringComparer.Ordinal);
        }
        try
        {
            using var document = FaceplatePackage.Parse(bytes.Value);
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                throw new IOException("Faceplate registry choices must be a JSON object.");
            }
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var property in document.RootElement.EnumerateObject())
            {
                if (
                    property.Value.ValueKind != JsonValueKind.String
                    || property.Value.GetString() is not { } hash
                    || !IsHash(hash)
                    || !result.TryAdd(property.Name, hash)
                )
                {
                    throw new IOException(
                        "Faceplate registry choices contain an invalid selection."
                    );
                }
            }
            return result;
        }
        catch (JsonException error)
        {
            throw new IOException("Faceplate registry choices have invalid JSON.", error);
        }
    }

    private static void CheckEntryRoot(string directory)
    {
        if (
            Path.Exists(directory)
            && (
                !Directory.Exists(directory)
                || (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0
            )
        )
        {
            throw new IOException(
                "The faceplate registry entries path must be a regular directory."
            );
        }
    }

    private static bool IsHash(string value) =>
        value.Length == 64 && value.All(character => char.IsAsciiHexDigitLower(character));

    private sealed record StorageMetadata(int FormatVersion, Guid? VersionGuid);
}
