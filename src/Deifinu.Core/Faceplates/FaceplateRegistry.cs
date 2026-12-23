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
    private readonly object _gate = new();
    private readonly FaceplateRegistryStore _store;
    private FaceplateRegistrySnapshot _state;

    private FaceplateRegistry(string root)
    {
        _store = new(root);
        _state = _store.Read();
    }

    public string Name => _store.Name;

    public IReadOnlyList<FaceplateEntry> Entries
    {
        get
        {
            lock (_gate)
                return _state.Entries;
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
            return _state.Resolve(containedType, contentHash);
    }

    internal FaceplateRegistrySnapshot Snapshot()
    {
        lock (_gate)
            return _state = _store.Read();
    }

    internal IReadOnlyList<FaceplateDependencyEvidence> GetDependencyEvidence(
        string definitionHash,
        string? snapshot = null
    ) => Snapshot().GetDependencyEvidence(definitionHash, snapshot);

    internal FaceplateRegistryReview Review(
        FaceplateCapture capture,
        IReadOnlyList<FaceplateDependencyEvidence>? dependencies = null,
        string? selectedType = null
    )
    {
        ArgumentNullException.ThrowIfNull(capture);
        return CreateReview(Snapshot(), capture, dependencies ?? [], selectedType);
    }

    internal FaceplateImportResult Register(
        FaceplateCapture capture,
        string reviewToken,
        IReadOnlyDictionary<string, string>? choices = null,
        IReadOnlyList<FaceplateDependencyEvidence>? dependencies = null,
        CancellationToken cancellationToken = default,
        string? selectedType = null
    )
    {
        ArgumentNullException.ThrowIfNull(capture);
        ArgumentException.ThrowIfNullOrWhiteSpace(reviewToken);
        if (!capture.CanRegister)
            throw new InvalidDataException("Resolve capture diagnostics before registering definitions.");

        lock (_gate)
        {
            using var lease = _store.Acquire(cancellationToken);
            var current = _store.Read();
            _store.Recover(current);
            var evidence = dependencies ?? [];
            var review = CreateReview(current, capture, evidence, selectedType);
            if (!string.Equals(review.Token, reviewToken, StringComparison.Ordinal))
                throw new InvalidDataException("The capture or faceplate registry changed. Review it again.");

            var selections = choices ?? new Dictionary<string, string>();
            ValidateSelections(review, selections);
            return Import(current, capture, selections, evidence, cancellationToken);
        }
    }

    public FaceplateImportResult Import(FaceplateCapture capture)
    {
        ArgumentNullException.ThrowIfNull(capture);
        lock (_gate)
        {
            if (capture.Entries.Count == 0)
                return Result(_state, capture, 0);

            using var lease = _store.Acquire(CancellationToken.None);
            var current = _store.Read();
            _store.Recover(current);
            return Import(current, capture, new Dictionary<string, string>(), [], default);
        }
    }

    public void Select(string containedType, string contentHash)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(containedType);
        ArgumentException.ThrowIfNullOrWhiteSpace(contentHash);
        lock (_gate)
        {
            if (!_store.Exists)
                throw InvalidSelection();

            using var lease = _store.Acquire(CancellationToken.None);
            var current = _store.Read();
            _store.Recover(current);
            var entry = current.Resolve(containedType, contentHash).Entry
                ?? throw InvalidSelection();
            var choices = new Dictionary<string, string>(current.Choices, StringComparer.Ordinal)
            {
                [containedType] = entry.ContentHash,
            };
            var updated = current with { Choices = choices };
            Publish(current, updated, [], default);
        }
    }

    private FaceplateImportResult Import(
        FaceplateRegistrySnapshot current,
        FaceplateCapture capture,
        IReadOnlyDictionary<string, string> selections,
        IReadOnlyList<FaceplateDependencyEvidence> dependencies,
        CancellationToken cancellationToken
    )
    {
        var entries = current.Entries.ToDictionary(entry => entry.ContentHash, StringComparer.Ordinal);
        var added = new List<FaceplateEntry>();
        foreach (var entry in capture.Entries)
        {
            if (entries.TryAdd(entry.ContentHash, entry))
                added.Add(entry);
            else if (entry.Warnings.Count != 0)
                entries[entry.ContentHash] = entries[entry.ContentHash] with { Warnings = entry.Warnings };
        }

        var choices = new Dictionary<string, string>(current.Choices, StringComparer.Ordinal);
        foreach (var selection in selections)
            choices[selection.Key] = selection.Value;

        var evidence = current.Evidence.ToDictionary(item => (item.DefinitionHash, item.SourceSnapshot));
        foreach (var item in dependencies)
        {
            if (!evidence.TryAdd((item.DefinitionHash, item.SourceSnapshot), item)
                && !SameEvidence(evidence[(item.DefinitionHash, item.SourceSnapshot)], item))
            {
                throw new InvalidDataException("The registry already has different evidence for this definition and snapshot.");
            }
        }

        var updated = new FaceplateRegistrySnapshot(
            Array.AsReadOnly(entries.Values.OrderBy(entry => entry.ContentHash, StringComparer.Ordinal).ToArray()),
            choices,
            Array.AsReadOnly(evidence.Values.ToArray())
        );
        Publish(current, updated, added, cancellationToken);
        return Result(updated, capture, added.Count);
    }

    private void Publish(
        FaceplateRegistrySnapshot current,
        FaceplateRegistrySnapshot updated,
        IReadOnlyList<FaceplateEntry> added,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!FaceplateRegistryStore.IndexBytes(current).AsSpan()
                .SequenceEqual(FaceplateRegistryStore.IndexBytes(updated)))
        {
            _store.Commit(current, updated, added, cancellationToken);
        }
        _state = updated;
    }

    private FaceplateRegistryReview CreateReview(
        FaceplateRegistrySnapshot current,
        FaceplateCapture capture,
        IReadOnlyList<FaceplateDependencyEvidence> evidence,
        string? selectedType
    )
    {
        var staged = capture.Entries.Select(entry => entry.ContentHash).ToHashSet(StringComparer.Ordinal);
        FaceplateRegistryStore.ValidateEvidence(evidence, staged);
        var definitions = new List<FaceplateRegistryReviewDefinition>();
        foreach (var group in capture.Entries.GroupBy(entry => entry.ContainedType, StringComparer.Ordinal))
        {
            var stored = current.Resolve(group.Key).Candidates.Select(entry => entry.ContentHash).ToArray();
            var candidates = stored.Concat(group.Select(entry => entry.ContentHash))
                .Distinct(StringComparer.Ordinal)
                .Order(StringComparer.Ordinal)
                .ToArray();
            var requiresSelection = candidates.Length > 1 && candidates.Length > stored.Length;
            foreach (var entry in group.DistinctBy(entry => entry.ContentHash))
            {
                definitions.Add(new(
                    entry.Type,
                    entry.Version,
                    entry.ContainedType,
                    entry.ContentHash,
                    candidates,
                    current.Choices.GetValueOrDefault(entry.ContainedType),
                    requiresSelection
                ));
            }
        }

        var reviewed = new
        {
            Registry = Convert.ToHexStringLower(SHA256.HashData(FaceplateRegistryStore.IndexBytes(current))),
            RegistryDirectory = _store.DirectoryPath,
            SelectedType = selectedType,
            Entries = capture.Entries.Select(entry => new
            {
                entry.ContentHash,
                entry.VersionGuid,
                entry.Warnings,
                Files = entry.Files.Select(file => new
                {
                    file.RelativePath,
                    Sha256 = Convert.ToHexStringLower(SHA256.HashData(file.Content.Span)),
                }),
            }),
            capture.Diagnostics,
            Evidence = FaceplateRegistryStore.OrderEvidence(evidence),
        };
        var token = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(reviewed)));
        return new(token, definitions.ToArray(), capture.Diagnostics);
    }

    private static void ValidateSelections(
        FaceplateRegistryReview review,
        IReadOnlyDictionary<string, string> selections
    )
    {
        foreach (var (token, hash) in selections)
        {
            if (!review.Definitions.Any(definition =>
                definition.ContainedType == token && definition.CandidateHashes.Contains(hash)))
            {
                throw new InvalidDataException("Faceplate selection does not name a reviewed entry.");
            }
        }
        if (review.Definitions.Any(definition =>
            definition.RequiresSelection && !selections.ContainsKey(definition.ContainedType)))
        {
            throw new InvalidDataException("Choose a definition for each reviewed faceplate conflict.");
        }
    }

    private static bool SameEvidence(FaceplateDependencyEvidence current, FaceplateDependencyEvidence added) =>
        current.Dependencies.Count == added.Dependencies.Count
        && current.Dependencies.ToHashSet().SetEquals(added.Dependencies);

    private static ArgumentException InvalidSelection() =>
        new("Faceplate selection does not name an entry in the registry.");

    private static FaceplateImportResult Result(
        FaceplateRegistrySnapshot state,
        FaceplateCapture capture,
        int added
    ) => new(
        added,
        capture.Entries.Count - added,
        state.Entries
            .GroupBy(entry => entry.ContainedType, StringComparer.Ordinal)
            .Count(group => group.Count() > 1),
        capture.Diagnostics
    );
}

internal sealed record FaceplateRegistryReview(
    string Token,
    IReadOnlyList<FaceplateRegistryReviewDefinition> Definitions,
    IReadOnlyList<FaceplateDiagnostic> Diagnostics
);

internal sealed record FaceplateRegistryReviewDefinition(
    string Type,
    string Version,
    string ContainedType,
    string ContentHash,
    IReadOnlyList<string> CandidateHashes,
    string? SelectedHash,
    bool RequiresSelection
);

internal sealed record FaceplateRegistrySnapshot(
    IReadOnlyList<FaceplateEntry> Entries,
    IReadOnlyDictionary<string, string> Choices,
    IReadOnlyList<FaceplateDependencyEvidence> Evidence
)
{
    public FaceplateResolution Resolve(string containedType, string? contentHash = null) =>
        FaceplateResolution.Find(
            Entries,
            containedType,
            contentHash ?? Choices.GetValueOrDefault(containedType)
        );

    public IReadOnlyList<FaceplateDependencyEvidence> GetDependencyEvidence(
        string definitionHash,
        string? snapshot = null
    ) => Evidence.Where(item =>
        item.DefinitionHash == definitionHash && (snapshot is null || item.SourceSnapshot == snapshot)
    ).ToArray();
}
