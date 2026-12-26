using System.Globalization;
using System.Text.Json;
using Deifinu.Core.Faceplates;

namespace Deifinu.Core.Vci;

internal sealed record NativeFaceplateChild(string ItemId, FaceplateEntry Entry);

/// <summary>Resolves each compiled type against one registry state before bundle publication.</summary>
internal sealed class NativeFaceplateBundlePlan(Func<string, FaceplateResolution?> resolve)
{
    internal const int MaximumDepth = 8;
    private readonly Dictionary<string, FaceplateResolution> _roots = new(StringComparer.Ordinal);
    private readonly Dictionary<string, IReadOnlyList<NativeFaceplateChild>> _children = new(
        StringComparer.Ordinal
    );
    private readonly Dictionary<string, HashSet<FaceplateDependencyReference>> _requirements = new(
        StringComparer.Ordinal
    );
    private readonly Dictionary<string, FaceplateEntry> _entries = new(StringComparer.Ordinal);
    private readonly Dictionary<string, FaceplateDependencyProof> _proofs = new(StringComparer.Ordinal);

    public IEnumerable<FaceplateEntry> Entries => _entries.Values;
    public bool HasChildren => _children.Values.Any(children => children.Count > 0);
    public bool HasRemappings => _proofs.Values.Any(proof => proof.Remappings.Any(ChangedListReference));

    public FaceplateResolution? PlannedRoot(string token) => _roots.GetValueOrDefault(token);

    public IReadOnlyList<NativeFaceplateChild> Children(FaceplateEntry entry) =>
        _children.TryGetValue(entry.ContentHash, out var children) ? children : [];

    public IReadOnlyList<FaceplateDependencyReference> Requirements(FaceplateEntry entry) =>
        _requirements.TryGetValue(entry.ContentHash, out var requirements)
            ? requirements.ToArray()
            : [];

    public IReadOnlyList<FaceplateDependencyRemapping> ListRemappings(FaceplateEntry entry) =>
        _proofs.TryGetValue(entry.ContentHash, out var proof)
            ? proof.Remappings.Where(ChangedListReference).ToArray()
            : [];

    private static bool ChangedListReference(FaceplateDependencyRemapping remapping) =>
        remapping.Source != remapping.Target
        && remapping.Source.Kind is FaceplateDependencyKind.TextList or FaceplateDependencyKind.GraphicList;

    public void AddRequirement(FaceplateEntry entry, FaceplateDependencyReference reference)
    {
        if (!_requirements.TryGetValue(entry.ContentHash, out var requirements))
            _requirements.Add(entry.ContentHash, requirements = []);
        requirements.Add(reference);
    }

    public FaceplateResolution Root(string token, Action<string> problem)
    {
        if (_roots.TryGetValue(token, out var known))
            return known;
        var resolution = resolve(token) ?? new(FaceplateResolutionStatus.Missing, null, []);
        if (resolution.Entry is { } entry && !Plan(entry, problem))
            resolution = resolution with { Entry = null, Status = FaceplateResolutionStatus.Missing };
        _roots.Add(token, resolution);
        return resolution;
    }

    public bool Plan(FaceplateEntry root, Action<string> problem)
    {
        var approved = new Dictionary<string, (FaceplateEntry Entry, IReadOnlyList<NativeFaceplateChild> Children, int Depth)>(StringComparer.Ordinal);
        if (Visit(root, [], approved, problem) is null)
            return false;
        foreach (var (hash, node) in approved)
        {
            _entries.TryAdd(hash, node.Entry);
            _children.TryAdd(hash, node.Children);
        }
        return true;
    }

    public FaceplateDependencyCatalog Catalog(FaceplateDependencyResources resources)
    {
        var definitions = Entries.Select(entry => new FaceplateDependencyDefinition(
            entry.ContainedType,
            entry.ContentHash,
            Requirements(entry)
        )).ToArray();
        return new(resources, definitions, _proofs);
    }

    public static FaceplateDependencyResources Resources(CompiledGraphicsExport export)
    {
        var completeKinds = new HashSet<FaceplateDependencyKind>();
        if (export.Lists is { } lists && export.ListDiagnostics.Count == 0)
        {
            if (lists.BlockedTextIds is not { Count: > 0 })
                completeKinds.Add(FaceplateDependencyKind.TextList);
            if (lists.BlockedGraphicIds is not { Count: > 0 })
                completeKinds.Add(FaceplateDependencyKind.GraphicList);
        }
        return new(
            export.Report.SavedContentId ?? throw new InvalidDataException("A Saved identity is required."),
            export.Lists,
            export.GraphicLookup,
            completeKinds
        );
    }

    public IEnumerable<VciDiagnostic> Verify(
        FaceplateDependencyCatalog catalog,
        Func<string, IReadOnlyList<FaceplateDependencyEvidence>> evidenceFor
    )
    {
        foreach (var entry in Entries)
        {
            var requirements = Requirements(entry);
            if (requirements.Count == 0)
                continue;
            var evidence = evidenceFor(entry.ContentHash)
                .OrderByDescending(item => item.SourceSnapshot == catalog.Snapshot);
            foreach (var candidate in evidence)
            {
                if (candidate.Dependencies.Any(item =>
                    catalog.Resolve(item.Reference) is { } current && current.Sha256 != item.Sha256
                ))
                    continue;
                var match = FaceplateDependencyReuse.Verify(
                    entry.ContentHash, candidate.SourceSnapshot, candidate, catalog, requirements
                );
                if (match.Proof is { } proof)
                {
                    _proofs.Add(entry.ContentHash, proof);
                    break;
                }
            }
            if (!_proofs.ContainsKey(entry.ContentHash))
            {
                yield return new(
                    "faceplate-dependency-recapture",
                    entry.ContainedType,
                    "Capture this faceplate again from the intended Saved compile to verify its dependencies."
                );
            }
        }
    }

    private int? Visit(
        FaceplateEntry entry,
        HashSet<string> visiting,
        Dictionary<string, (FaceplateEntry Entry, IReadOnlyList<NativeFaceplateChild> Children, int Depth)> approved,
        Action<string> problem
    )
    {
        if (visiting.Count >= MaximumDepth || !visiting.Add(entry.ContentHash))
        {
            problem("A nested faceplate chain is cyclic or exceeds the supported depth.");
            return null;
        }
        try
        {
            if (approved.TryGetValue(entry.ContentHash, out var cached))
            {
                if (visiting.Count - 1 + cached.Depth > MaximumDepth)
                {
                    problem("A nested faceplate chain exceeds the supported depth.");
                    return null;
                }
                return cached.Depth;
            }
            var depth = 1;
            var links = new List<NativeFaceplateChild>();
            foreach (var (id, token) in ReadChildren(entry))
            {
                if (resolve(token)?.Entry is not { } child)
                {
                    problem($"Nested faceplate '{token}' is missing or ambiguous.");
                    return null;
                }
                if (Visit(child, visiting, approved, problem) is not { } childDepth)
                    return null;
                links.Add(new(id, child));
                depth = Math.Max(depth, childDepth + 1);
            }
            approved.Add(entry.ContentHash, (entry, links.AsReadOnly(), depth));
            return depth;
        }
        catch (Exception exception) when (exception is IOException or JsonException)
        {
            problem($"The nested links in '{entry.ContainedType}' are invalid. {exception.Message}");
            return null;
        }
        finally
        {
            visiting.Remove(entry.ContentHash);
        }
    }

    private static IReadOnlyList<(string, string)> ReadChildren(FaceplateEntry entry)
    {
        var file = entry.Files.FirstOrDefault(file => file.RelativePath == FaceplateEntry.DefinitionPath)
            ?? throw new IOException("The faceplate definition is missing.");
        using var document = FaceplatePackage.Parse(file.Content);
        FaceplateDefinitionContract.Validate(document.RootElement);
        return ReadChildren(document.RootElement);
    }

    internal static IReadOnlyList<(string Id, string Token)> ReadChildren(JsonElement definition)
    {
        if (!definition.TryGetProperty("screenItems", out var items))
            return [];
        var ids = items.EnumerateArray().Select(ItemId).ToLookup(id => id, StringComparer.Ordinal);
        var result = new List<(string, string)>();
        foreach (var item in items.EnumerateArray())
        {
            if (FaceplatePackage.String(item, "type") != "HmiFaceplateContainer")
                continue;
            if (ItemId(item) is not { Length: > 0 } id || ids[id].Skip(1).Any())
                throw new IOException("A nested container requires a unique element ID.");
            if (
                !item.TryGetProperty("properties", out var properties)
                || FaceplatePackage.String(properties, "ContainedType") is not { Length: > 0 } token
            )
                throw new IOException("A nested container requires an exact compiled type and version.");
            result.Add((id, token));
        }
        return result;
    }

    private static string? ItemId(JsonElement item) =>
        item.TryGetProperty("elementId", out var id)
            ? id.ValueKind switch
            {
                JsonValueKind.String => id.GetString(),
                JsonValueKind.Number when id.TryGetInt64(out var number) && number is >= -9007199254740991 and <= 9007199254740991
                    => number.ToString(CultureInfo.InvariantCulture),
                _ => null,
            }
            : null;
}
