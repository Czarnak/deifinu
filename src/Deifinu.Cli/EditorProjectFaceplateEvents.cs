using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Vci;

namespace Deifinu.Cli;

internal sealed partial class EditorProjectCommands
{
    private static string? ReadString(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object
        && element.TryGetProperty(property, out var value)
        && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    // A standalone screen has no trusted interface declarations. Only a project edit
    // can supply them, from the exact captured definition pinned by its manifest.
    private static Dictionary<string, JsonElement>? ReadFaceplateEvents(
        EditorProject project,
        EditorProjectScreen target,
        JsonElement operations,
        List<EditorProjectGuard> guards
    )
    {
        if (project.Contents["faceplates"] is not JsonArray { Count: > 0 } references)
            return null;

        // Walk from each assignment back to the original item or the addItem
        // that introduced its exact type, including chains of renamed copies.
        var items = new HashSet<string>(StringComparer.Ordinal);
        var tokens = new HashSet<string>(StringComparer.Ordinal);
        foreach (var op in operations.EnumerateArray().Reverse())
        {
            var kind = ReadString(op, "op");
            if (kind == "setEvent" && ReadString(op, "event") is not ("Activated" or "Deactivated")
                && ReadString(op, "item") is { } item)
                items.Add(item);
            else if (kind is "renameItem" or "copyItem" && ReadString(op, "name") is { } name
                && items.Remove(name) && ReadString(op, "item") is { } original)
                items.Add(original);
            else if (kind == "addItem" && ReadString(op, "name") is { } added && items.Remove(added)
                && ReadString(op, "type") == "HmiFaceplateContainer" && op.TryGetProperty("set", out var properties)
                && ReadString(properties, "ContainedType") is { } addedToken)
                tokens.Add(addedToken);
        }
        if (items.Count == 0 && tokens.Count == 0)
            return null;

        var links = EditorProjectInventory.CapturedFaceplateLinks(project);
        Collect(target.View.Root);

        var declarations = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        var reader = new FaceplateFileReader();
        long remaining = FaceplateFileReader.MaximumCatalogBytes;
        foreach (var group in references.OfType<JsonObject>().GroupBy(entry =>
            EditorProject.String(entry["containedType"]), StringComparer.Ordinal))
        {
            if (group.Key is not { } token || group.Count() != 1
                || !tokens.Contains(token) || !links.TryGetValue(token, out var link)
                || link.Path is not { } path || !EditorProject.IsFaceplateDefinitionPath(path))
                continue;

            var reference = group.Single();
            var file = project.Resolve(path);
            var bytes = EditorProject.ReadProjectJsonBytes(file);
            remaining -= bytes.Length;
            if (remaining < 0)
                throw new InvalidDataException("Faceplate event declarations exceed the capture budget.");
            using var document = FaceplatePackage.Parse(bytes);
            if (!document.RootElement.TryGetProperty("interfaceEvents", out var events)
                || events.ValueKind != JsonValueKind.Array)
                continue;

            var entry = FaceplatePackage.Read(reader, Path.GetDirectoryName(file)!, bytes, null, null,
                requireViewerDefinition: true);
            if (entry.ContainedType != token || entry.Type != EditorProject.String(reference["type"])
                || entry.Version != EditorProject.String(reference["version"])
                || !entry.ContentHash.Equals(link.ContentHash, StringComparison.OrdinalIgnoreCase))
                throw new EditorProjectException("stale_faceplate", "The captured faceplate changed. Reopen the project.");
            declarations.Add(token, events.Clone());
            guards.Add(new(path, bytes));
        }
        return declarations.Count == 0 ? null : declarations;

        void Collect(VciScreenNode node)
        {
            if (node.FaceplateType is { } token)
            {
                if (items.Contains(node.Name))
                    tokens.Add(token);
                if (node.Faceplate is { } pin && links.TryGetValue(token, out var link)
                    && (pin.Status != "resolved" || pin.Path != link.Path
                        || !string.Equals(pin.ContentHash, link.ContentHash, StringComparison.OrdinalIgnoreCase)))
                    links.Remove(token);
            }
            foreach (var child in node.Children)
                Collect(child);
        }
    }
}
