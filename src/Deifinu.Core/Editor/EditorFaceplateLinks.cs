using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Editor;

// Keep schema 0.6 project reads in step with web/src/bundle/faceplateLinks.ts.
internal static class EditorFaceplateLinks
{
    private sealed record Definition(
        JsonObject Reference,
        string? Type,
        string? Version,
        string? CompiledName,
        Dictionary<string, string> Containers
    )
    {
        public List<string> Children { get; } = [];
    }

    internal static void Validate(JsonNode? faceplates, Func<string, byte[]> read)
    {
        if (faceplates is not JsonArray references)
            throw new InvalidDataException("A bundle faceplate list is invalid.");

        var definitions = new Dictionary<string, Definition>(StringComparer.Ordinal);
        foreach (var node in references)
        {
            if (
                node is not JsonObject reference
                || EditorProject.String(reference["path"]) is not { Length: > 0 } path
                || definitions.ContainsKey(path)
            )
                throw new InvalidDataException("A faceplate definition needs a unique path.");

            using var document = FaceplatePackage.Parse(read(path));
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                throw new InvalidDataException($"Invalid faceplate definition in '{path}'.");
            FaceplateDefinitionContract.Validate(root);
            definitions.Add(path, new(
                reference,
                FaceplatePackage.String(root, "type"),
                FaceplatePackage.String(root, "version"),
                FaceplatePackage.String(root, "compiledName"),
                NativeFaceplateBundlePlan.ReadChildren(root)
                    .ToDictionary(item => item.Id, item => item.Token, StringComparer.Ordinal)
            ));
        }

        foreach (var (path, definition) in definitions)
        {
            foreach (var child in Entries(definition.Reference, "children"))
            {
                if (
                    EditorProject.String(child["itemId"]) is not { } id
                    || !definition.Containers.Remove(id, out var token)
                    || EditorProject.String(child["path"]) is not { } targetPath
                    || !definitions.TryGetValue(targetPath, out var target)
                    || !Matches(child, token, target)
                )
                    throw new InvalidDataException($"Invalid nested faceplate link in '{path}'.");
                definition.Children.Add(targetPath);
            }
            if (definition.Containers.Count != 0)
                throw new InvalidDataException($"Missing nested faceplate link in '{path}'.");

            var remapped = new HashSet<(string Kind, string? Name, int? ObjectId, int? ElementId)>();
            foreach (var mapping in Entries(definition.Reference, "listRemappings"))
            {
                if (
                    EditorProject.String(mapping["kind"]) is not { } kind
                    || mapping["source"] is not JsonObject source
                    || !remapped.Add((
                        kind,
                        EditorProject.String(source["name"]),
                        ListId(source["objectId"]),
                        ListId(source["elementId"])
                    ))
                )
                    throw new InvalidDataException($"Invalid or duplicate list remapping in '{path}'.");
            }
        }

        var depths = new Dictionary<string, int>(StringComparer.Ordinal);
        var visiting = new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in definitions.Keys)
            Depth(path);

        int Depth(string path)
        {
            if (visiting.Count >= NativeFaceplateBundlePlan.MaximumDepth || !visiting.Add(path))
                throw new InvalidDataException($"Cyclic or too deeply nested faceplate in '{path}'.");
            if (!depths.TryGetValue(path, out var depth))
            {
                depth = 1;
                foreach (var child in definitions[path].Children)
                    depth = Math.Max(depth, Depth(child) + 1);
                depths.Add(path, depth);
            }
            visiting.Remove(path);
            if (visiting.Count + depth > NativeFaceplateBundlePlan.MaximumDepth)
                throw new InvalidDataException($"Too deeply nested faceplate in '{path}'.");
            return depth;
        }
    }

    private static bool Matches(JsonObject child, string token, Definition target) =>
        EditorProject.String(child["containedType"]) == token
        && EditorProject.String(target.Reference["containedType"]) == token
        && target.CompiledName == token
        && target.Type is { Length: > 0 }
        && EditorProject.String(child["type"]) == target.Type
        && EditorProject.String(target.Reference["type"]) == target.Type
        && target.Version is { Length: > 0 }
        && EditorProject.String(child["version"]) == target.Version
        && EditorProject.String(target.Reference["version"]) == target.Version
        && EditorProject.String(child["contentHash"]) is { Length: 64 } hash
        && hash.All(char.IsAsciiHexDigit)
        && hash.Equals(EditorProject.String(target.Reference["contentHash"]), StringComparison.OrdinalIgnoreCase);

    private static IEnumerable<JsonObject> Entries(JsonObject reference, string name)
    {
        if (!reference.TryGetPropertyValue(name, out var value))
            yield break;
        if (value is not JsonArray { Count: > 0 } entries)
            throw new InvalidDataException($"A faceplate {name} list is invalid.");
        foreach (var entry in entries)
            yield return entry as JsonObject
                ?? throw new InvalidDataException($"A faceplate {name} entry is invalid.");
    }

    private static int? ListId(JsonNode? node) =>
        node is null ? null
        : node is JsonValue value && value.TryGetValue<int>(out var id) ? id
        : throw new InvalidDataException("A faceplate list ID is invalid.");
}
