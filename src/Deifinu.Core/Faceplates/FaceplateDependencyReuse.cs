namespace Deifinu.Core.Faceplates;

internal enum FaceplateDependencyKind
{
    TextList,
    GraphicList,
    Graphic,
    Faceplate,
}

internal sealed record FaceplateDependencyReference(
    FaceplateDependencyKind Kind,
    string? Name = null,
    int? ObjectId = null,
    int? ElementId = null
);

internal sealed record FaceplateDependencyFingerprint(
    FaceplateDependencyReference Reference,
    string Sha256
)
{
    public static bool IsDigest(string? digest) =>
        digest is { Length: 64 } && digest.All(char.IsAsciiHexDigit);
}

internal sealed record FaceplateDependencyEvidence(
    string DefinitionHash,
    string SourceSnapshot,
    IReadOnlyList<FaceplateDependencyFingerprint> Dependencies
);

internal sealed record FaceplateDependencyRemapping(
    FaceplateDependencyReference Source,
    FaceplateDependencyReference Target,
    string Sha256
);

internal sealed record FaceplateDependencyProof(
    string DefinitionHash,
    string SourceSnapshot,
    string TargetSnapshot,
    IReadOnlyList<FaceplateDependencyRemapping> Remappings
);

internal sealed record FaceplateDependencyReuse(FaceplateDependencyProof? Proof, string? Diagnostic)
{
    public bool CanReuse => Diagnostic is null;

    public static FaceplateDependencyEvidence? Capture(
        string definitionHash,
        FaceplateDependencyCatalog source,
        IEnumerable<FaceplateDependencyReference> requirements
    )
    {
        ArgumentException.ThrowIfNullOrEmpty(definitionHash);
        var dependencies = new List<FaceplateDependencyFingerprint>();
        foreach (var requirement in requirements.Distinct())
        {
            if (source.Resolve(requirement) is not { } resolved)
                return null;
            dependencies.Add(new(requirement, resolved.Sha256));
        }
        return new(definitionHash, source.Snapshot, dependencies.AsReadOnly());
    }

    public static FaceplateDependencyReuse Verify(
        string definitionHash,
        string? sourceSnapshot,
        FaceplateDependencyEvidence? evidence,
        FaceplateDependencyCatalog target,
        IEnumerable<FaceplateDependencyReference> requirements
    )
    {
        var required = requirements.Distinct().ToArray();
        if (required.Length == 0)
            return new(null, null);
        if (
            evidence is null
            || string.IsNullOrEmpty(sourceSnapshot)
            || !string.Equals(
                evidence.DefinitionHash,
                definitionHash,
                StringComparison.OrdinalIgnoreCase
            )
            || !string.Equals(evidence.SourceSnapshot, sourceSnapshot, StringComparison.Ordinal)
        )
        {
            return Recapture(
                "Dependency evidence is missing for this definition and source snapshot."
            );
        }

        var fingerprints = new Dictionary<FaceplateDependencyReference, string>();
        foreach (var dependency in evidence.Dependencies)
        {
            if (
                !FaceplateDependencyFingerprint.IsDigest(dependency.Sha256)
                || !fingerprints.TryAdd(dependency.Reference, dependency.Sha256.ToLowerInvariant())
            )
            {
                return Recapture("The stored dependency evidence is invalid or ambiguous.");
            }
        }
        if (
            fingerprints.Count != required.Length
            || required.Any(reference => !fingerprints.ContainsKey(reference))
        )
        {
            return Recapture("The stored dependency scope does not match the definition.");
        }

        var remappings = new List<FaceplateDependencyRemapping>(required.Length);
        foreach (var reference in required)
        {
            var digest = fingerprints[reference];
            var current = target.Resolve(reference);
            if (current?.Sha256 != digest)
                current =
                    sourceSnapshot == target.Snapshot
                        ? null
                        : target.FindEquivalent(reference.Kind, digest);
            if (current is null)
                return Recapture(
                    "The target snapshot has no verified, unambiguous dependency match."
                );
            remappings.Add(new(reference, current.Reference, digest));
        }
        return new(
            new(definitionHash, sourceSnapshot, target.Snapshot, remappings.AsReadOnly()),
            null
        );
    }

    private static FaceplateDependencyReuse Recapture(string reason) =>
        new(null, reason + " Capture the faceplate again from the intended Saved compile.");
}
