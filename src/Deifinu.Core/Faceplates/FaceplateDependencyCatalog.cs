using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Faceplates;

internal sealed record FaceplateDependencyDefinition(
    string Name,
    string ContentHash,
    IReadOnlyList<FaceplateDependencyReference> Dependencies
);

/// <summary>Read-only resource lookups for a single Saved snapshot.</summary>
internal sealed class FaceplateDependencyResources(
    string snapshot,
    CompiledListIndex? lists,
    CompiledGraphicLookup? graphics,
    IReadOnlySet<FaceplateDependencyKind>? completeKinds
)
{
    public string Snapshot { get; } =
        !string.IsNullOrEmpty(snapshot)
            ? snapshot
            : throw new ArgumentException("A Saved snapshot identity is required.", nameof(snapshot));
    public CompiledListIndex? Lists { get; } = lists;
    public GraphicsIndex? Graphics { get; } = graphics?.Index;
    public IReadOnlySet<FaceplateDependencyKind>? CompleteKinds { get; } = completeKinds;
    public CompiledListLookup ListLookup { get; } = new(lists);
    public IReadOnlyDictionary<string, GraphicsIndexEntry> GraphicKeys { get; } =
        graphics?.Keys ?? new Dictionary<string, GraphicsIndexEntry>().AsReadOnly();
}

/// <summary>Fingerprints the definitions and proofs selected by one traversal.</summary>
internal sealed class FaceplateDependencyCatalog(
    FaceplateDependencyResources resources,
    IReadOnlyList<FaceplateDependencyDefinition>? nested,
    IReadOnlyDictionary<string, FaceplateDependencyProof>? verifiedDefinitions = null
)
{
    private const int MaximumNestedDepth = 64;
    private const int FingerprintVersion = 1;
    private readonly ILookup<string, FaceplateDependencyDefinition> _nested = (
        nested ?? []
    ).ToLookup(definition => definition.Name, StringComparer.Ordinal);

    public FaceplateDependencyCatalog(
        string snapshot,
        CompiledListIndex? lists = null,
        GraphicsIndex? graphics = null,
        IReadOnlyList<FaceplateDependencyDefinition>? nested = null,
        IReadOnlySet<FaceplateDependencyKind>? completeKinds = null,
        IReadOnlyDictionary<string, FaceplateDependencyProof>? verifiedDefinitions = null
    ) : this(
        new FaceplateDependencyResources(snapshot, lists, graphics is null ? null : new(graphics), completeKinds),
        nested,
        verifiedDefinitions
    ) { }

    public string Snapshot => resources.Snapshot;

    public FaceplateDependencyFingerprint? Resolve(FaceplateDependencyReference reference) =>
        Resolve(reference, [], 0);

    public FaceplateDependencyFingerprint? FindEquivalent(
        FaceplateDependencyKind kind,
        string digest
    )
    {
        // A projected index may have omitted unsupported or conflicting candidates.
        if (resources.CompleteKinds?.Contains(kind) != true)
            return null;

        IEnumerable<string> names = kind switch
        {
            FaceplateDependencyKind.TextList => resources.Lists?.TextLists.Keys ?? [],
            FaceplateDependencyKind.GraphicList => resources.Lists?.GraphicLists.Keys ?? [],
            FaceplateDependencyKind.Graphic => resources.Graphics?.Graphics.Select(entry =>
                GraphicsIndex.Key(entry.Id, entry.Name)
            ) ?? [],
            FaceplateDependencyKind.Faceplate => _nested.Select(group => group.Key),
            _ => [],
        };
        FaceplateDependencyFingerprint? match = null;
        foreach (var name in names)
        {
            var candidate = ResolveNamedCandidate(kind, name);
            if (candidate is null)
                return null; // An unresolved candidate could also match.
            if (candidate.Sha256 != digest)
                continue;
            if (match is not null)
                return null;
            match = candidate;
        }
        return match;
    }

    private FaceplateDependencyFingerprint? ResolveNamedCandidate(
        FaceplateDependencyKind kind,
        string name
    )
    {
        var reference = new FaceplateDependencyReference(kind, name);
        var definitions = kind switch
        {
            FaceplateDependencyKind.TextList => resources.Lists?.TextLists,
            FaceplateDependencyKind.GraphicList => resources.Lists?.GraphicLists,
            _ => null,
        };
        if (definitions is not null && definitions.TryGetValue(name, out var definition))
        {
            var listKind =
                kind == FaceplateDependencyKind.TextList
                    ? CompiledListKind.Text
                    : CompiledListKind.Graphic;
            if (resources.ListLookup.Find(listKind, name)?.Name != name)
            {
                if (resources.ListLookup.Find(listKind, definition.ObjectId, definition.Id)?.Name != name)
                    return null;
                reference = new(kind, ObjectId: definition.ObjectId, ElementId: definition.Id);
            }
        }
        return Resolve(reference);
    }

    private FaceplateDependencyFingerprint? Resolve(
        FaceplateDependencyReference reference,
        Dictionary<string, string?> nestedFingerprints,
        int depth
    )
    {
        var hasName = !string.IsNullOrEmpty(reference.Name);
        if (hasName && (reference.ObjectId is not null || reference.ElementId is not null))
            return null;

        var digest = reference.Kind switch
        {
            FaceplateDependencyKind.TextList => ListDigest(reference, CompiledListKind.Text),
            FaceplateDependencyKind.GraphicList => ListDigest(reference, CompiledListKind.Graphic),
            FaceplateDependencyKind.Graphic when hasName => GraphicDigest(reference.Name!),
            FaceplateDependencyKind.Faceplate when hasName => NestedDigest(
                reference.Name!,
                nestedFingerprints,
                depth
            ),
            _ => null,
        };
        return digest is null ? null : new(reference, digest);
    }

    private string? ListDigest(FaceplateDependencyReference reference, CompiledListKind kind)
    {
        var resolved = reference switch
        {
            { Name: { Length: > 0 } name } => resources.ListLookup.Find(kind, name),
            { ObjectId: >= 0 and { } owner, ElementId: >= 0 and { } id } => resources.ListLookup.Find(
                kind,
                owner,
                id
            ),
            { ObjectId: null, ElementId: >= 0 and { } id } => resources.ListLookup.Find(kind, id),
            _ => null,
        };
        if (
            resolved?.Definition is not { } definition
            || definition.Mode is not ("value" or "bit" or "bit-number")
        )
        {
            return null;
        }
        var rows = new List<EntryMeaning>(definition.Entries.Count);
        foreach (var entry in definition.Entries)
        {
            if (
                !ValidCondition(definition.Mode, entry) || DescribeEntry(kind, entry) is not { } row
            )
            {
                return null;
            }
            rows.Add(row);
        }
        EntryMeaning? fallback = null;
        if (definition.Default is { } defaultEntry)
        {
            fallback = DescribeEntry(
                kind,
                defaultEntry with
                {
                    Value = null,
                    From = null,
                    To = null,
                }
            );
            if (fallback is null)
                return null;
        }
        return Digest(
            new
            {
                FingerprintVersion,
                Kind = reference.Kind,
                definition.Mode,
                rows,
                fallback,
            }
        );
    }

    private static bool ValidCondition(string mode, CompiledListEntry entry)
    {
        if (entry.Value is { } value)
        {
            return entry.From is null
                && entry.To is null
                && double.IsFinite(value)
                && (
                    mode switch
                    {
                        "bit" => value is 0 or 1,
                        "bit-number" => double.IsInteger(value) && value is >= 0 and <= 31,
                        _ => true,
                    }
                );
        }
        return mode == "value"
            && entry.From is { } from
            && entry.To is { } to
            && double.IsFinite(from)
            && double.IsFinite(to)
            && from <= to;
    }

    private EntryMeaning? DescribeEntry(CompiledListKind kind, CompiledListEntry entry)
    {
        if (kind == CompiledListKind.Text && entry.Text is { } text && entry.Graphic is null)
        {
            // Translation order is part of the renderer's locale fallback.
            return new(entry.Value, entry.From, entry.To, text.ToArray(), null);
        }
        if (
            kind == CompiledListKind.Graphic
            && entry.Text is null
            && entry.Graphic is { } graphic
            && GraphicDigest(graphic) is { } graphicDigest
        )
        {
            return new(entry.Value, entry.From, entry.To, null, graphicDigest);
        }
        return null;
    }

    private string? GraphicDigest(string name)
    {
        if (
            !resources.GraphicKeys.TryGetValue(name, out var entry)
            || !FaceplateDependencyFingerprint.IsDigest(entry.Sha256)
            || entry.Format is not ("png" or "svg")
        )
        {
            return null;
        }
        return Digest(
            new
            {
                FingerprintVersion,
                entry.Format,
                Sha256 = entry.Sha256.ToLowerInvariant(),
            }
        );
    }

    private string? NestedDigest(
        string name,
        Dictionary<string, string?> nestedFingerprints,
        int depth
    )
    {
        if (depth >= MaximumNestedDepth)
            return null;
        if (nestedFingerprints.TryGetValue(name, out var existing))
            return existing;
        if (
            _nested[name].Take(2).ToArray() is not [var definition]
            || string.IsNullOrEmpty(definition.ContentHash)
        )
            return null;

        // A recursive dependency reaches this pending entry and invalidates the proof.
        nestedFingerprints.Add(name, null);
        var scope = new List<FaceplateDependencyFingerprint>();
        var remappings = verifiedDefinitions?.GetValueOrDefault(definition.ContentHash)?.Remappings;
        foreach (var dependency in definition.Dependencies.Distinct()
            .OrderBy(item => item.Kind)
            .ThenBy(item => item.Name, StringComparer.Ordinal)
            .ThenBy(item => item.ObjectId)
            .ThenBy(item => item.ElementId))
        {
            var target = remappings?.FirstOrDefault(mapping => mapping.Source == dependency)?.Target
                ?? dependency;
            if (Resolve(target, nestedFingerprints, depth + 1) is not { } fingerprint)
                return null;
            scope.Add(fingerprint with { Reference = dependency });
        }
        var digest = Digest(
            new
            {
                FingerprintVersion,
                definition.ContentHash,
                scope,
            }
        );
        nestedFingerprints[name] = digest;
        return digest;
    }

    private static string Digest<T>(T value) =>
        Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(value)));

    private sealed record EntryMeaning(
        double? Value,
        double? From,
        double? To,
        KeyValuePair<string, string>[]? Text,
        string? GraphicDigest
    );
}
