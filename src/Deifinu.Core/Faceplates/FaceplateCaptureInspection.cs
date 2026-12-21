using System.Text.Json;
using Deifinu.Core.Editor;

namespace Deifinu.Core.Faceplates;

/// <summary>Summarizes a staged capture for review without exposing definition or script bodies.</summary>
internal sealed record FaceplateCaptureInspection(
    string? SelectedType,
    FaceplateRegistryReview Review,
    IReadOnlyList<FaceplateDependencyEvidence> Dependencies,
    IReadOnlyList<FaceplateCaptureDifference> Differences
)
{
    public static void RequireSeparateRegistry(string sourceDirectory, string registryDirectory)
    {
        var source = EditorProjectPaths.FullPath(sourceDirectory);
        var registry = EditorProjectPaths.FullPath(registryDirectory);
        if (Path.GetRelativePath(source, registry) == "." || EditorProjectPaths.IsInside(source, registry))
            throw new InvalidDataException("Choose a faceplate registry outside the compiled source folder.");
    }

    public static FaceplateCaptureInspection Create(
        FaceplateRegistry registry,
        FaceplateCapture capture,
        IReadOnlyList<FaceplateDependencyEvidence> dependencies,
        string? selectedType = null
    )
    {
        var review = registry.Review(capture, dependencies, selectedType);
        var existing = registry.Entries.ToLookup(entry => entry.ContainedType, StringComparer.Ordinal);
        var staged = capture.Entries
            .DistinctBy(entry => entry.ContentHash, StringComparer.Ordinal)
            .ToDictionary(entry => entry.ContentHash, StringComparer.Ordinal);
        var differences = new List<FaceplateCaptureDifference>();
        foreach (var definition in review.Definitions)
        {
            var baseline = existing[definition.ContainedType]
                .FirstOrDefault(entry => entry.ContentHash == definition.ContentHash)
                ?? existing[definition.ContainedType]
                    .FirstOrDefault(entry => entry.ContentHash == definition.SelectedHash)
                ?? existing[definition.ContainedType].FirstOrDefault();
            if (baseline is null)
                differences.Add(new(definition.ContentHash, null, [], 0));
            else if (baseline.ContentHash == definition.ContentHash)
                differences.Add(new(definition.ContentHash, baseline.ContentHash, [], 0));
            else
                differences.Add(Compare(baseline, staged[definition.ContentHash]));
        }
        return new(selectedType, review, dependencies, differences);
    }

    private static FaceplateCaptureDifference Compare(FaceplateEntry baseline, FaceplateEntry candidate)
    {
        using var left = ReadDefinition(baseline);
        using var right = ReadDefinition(candidate);
        var names = left.RootElement.EnumerateObject().Select(property => property.Name)
            .Concat(right.RootElement.EnumerateObject().Select(property => property.Name))
            .Distinct(StringComparer.Ordinal)
            .Where(name => name != "source")
            .Order(StringComparer.Ordinal);
        var sections = names.Where(name =>
                !left.RootElement.TryGetProperty(name, out var oldValue)
                || !right.RootElement.TryGetProperty(name, out var newValue)
                || !JsonElement.DeepEquals(oldValue, newValue))
            .ToArray();

        var oldGraphics = Graphics(baseline);
        var newGraphics = Graphics(candidate);
        var graphicsChanged = oldGraphics.Keys.Union(newGraphics.Keys, StringComparer.Ordinal).Count(path =>
            !oldGraphics.TryGetValue(path, out var oldGraphic)
            || !newGraphics.TryGetValue(path, out var newGraphic)
            || !oldGraphic.Span.SequenceEqual(newGraphic.Span));
        return new(candidate.ContentHash, baseline.ContentHash, sections, graphicsChanged);
    }

    private static JsonDocument ReadDefinition(FaceplateEntry entry) =>
        FaceplatePackage.Parse(entry.Files.Single(file => file.RelativePath == FaceplateEntry.DefinitionPath).Content);

    private static Dictionary<string, ReadOnlyMemory<byte>> Graphics(FaceplateEntry entry) =>
        entry.Files
            .Where(file => file.RelativePath is not (FaceplateEntry.DefinitionPath or FaceplatePackage.DecodedPath))
            .ToDictionary(file => file.RelativePath, file => file.Content, StringComparer.Ordinal);
}

internal sealed record FaceplateCaptureDifference(
    string ContentHash,
    string? BaselineHash,
    IReadOnlyList<string> ChangedSections,
    int ChangedGraphics
);
