using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Core.Editor;
using static Deifinu.Cli.ScreenFileCommands;

namespace Deifinu.Cli;

internal sealed partial class EditorProjectCommands
{
    private static bool IsContentOperation(JsonElement operation) =>
        operation.ValueKind == JsonValueKind.Object
        && operation.TryGetProperty("op", out var name)
        && name.ValueKind == JsonValueKind.String
        && (IsTagEdit(name.GetString()) || name.GetString() is "createGlobalScript" or "setGlobalScript"
            or "renameGlobalFunction" or "renameGlobalScript" or "deleteGlobalScript");

    private static bool IsTagEdit(string? name) =>
        name is "createTagTable" or "upsertInternalTags" or "renameInternalTag" or "deleteInternalTag";

    private static ContentPlan PlanContent(
        EditorProject project,
        JsonElement[] operations,
        IReadOnlyList<EditorProjectChange> pending,
        string? eventPath = null,
        IReadOnlyDictionary<string, EditorFile>? checkedInputs = null
    )
    {
        var files = new Dictionary<string, string>(StringComparer.Ordinal);
        var originals = new Dictionary<string, EditorFile>(StringComparer.Ordinal);
        var staged = pending.ToDictionary(change => change.Path, StringComparer.Ordinal);
        var sourcePaths = project.SourceFiles.ToHashSet(StringComparer.Ordinal);
        var editsTags = operations.Any(operation => IsTagEdit(operation.GetProperty("op").GetString()));
        var editsScripts = operations.Any(operation => !IsTagEdit(operation.GetProperty("op").GetString()));
        var checkReferences = operations.Any(operation =>
            operation.GetProperty("op").GetString() is "renameGlobalFunction" or "renameGlobalScript" or "deleteGlobalScript");
        if (checkReferences && project.Contents["faceplates"] is JsonArray faceplates)
        {
            sourcePaths.UnionWith(faceplates.OfType<JsonObject>()
                .Select(reference => EditorProject.String(reference["path"]))
                .OfType<string>()
                .Where(EditorProject.IsFaceplateDefinitionPath));
        }
        var candidatePaths = sourcePaths.Concat(staged.Keys)
            .Where(path => (editsTags && IsTagTablePath(path)) || (editsScripts && IsScriptEditInput(path)) || (checkReferences &&
                (path.EndsWith(".xml", StringComparison.OrdinalIgnoreCase) || EditorProject.IsFaceplateDefinitionPath(path))))
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        long length = 0;
        foreach (var path in candidatePaths)
        {
            // An import rewrite can turn an unchanged screen companion into a write.
            // Keep the first read as the transaction's expected version in either case.
            if (sourcePaths.Contains(path))
                originals.Add(path, checkedInputs?.GetValueOrDefault(path) ?? EditorFile.Read(project.Resolve(path)));

            var bytes = staged.TryGetValue(path, out var change)
                ? change.After
                : originals.GetValueOrDefault(path)?.Bytes;
            if (bytes is null)
                continue;
            length += bytes.LongLength;
            if (length > 64L * 1024 * 1024)
                throw new IOException("Project content inputs exceed 64 MiB.");
            var start = bytes.AsSpan().StartsWith(Encoding.UTF8.Preamble) ? Encoding.UTF8.Preamble.Length : 0;
            files.Add(path, Encoding.UTF8.GetString(bytes.AsSpan(start)));
        }

        var baseline = project.Baseline.Select(entry => entry.Path).ToArray();
        var tagBaseline = new Dictionary<string, string>(StringComparer.Ordinal);
        if (editsTags)
        {
            foreach (var path in baseline.Where(IsTagTablePath))
            {
                var file = EditorFile.Read(project.ResolveBaseline(path));
                length += file.Bytes.LongLength;
                if (length > 64L * 1024 * 1024)
                    throw new IOException("Project content inputs exceed 64 MiB.");
                tagBaseline.Add(path, file.Text);
            }
        }
        var result = JsonSerializer.Deserialize<ContentResult>(
            EditorScriptHost.EditProjectContent(JsonSerializer.Serialize(new { files, baseline, tagBaseline, operations, eventPath }, BridgeJson)),
            BridgeJson
        ) ?? throw new InvalidOperationException("The CLI editor returned an invalid project content response.");

        var changes = new List<EditorProjectChange>();
        if (result.Diagnostics.Any(issue => issue.Severity == "error"))
            return new(changes, [], result.Diagnostics, result.EventImports);

        var known = project.SourceFiles.ToHashSet(StringComparer.OrdinalIgnoreCase);
        var originalSources = baseline.ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var (path, text) in result.Changes)
        {
            var original = originals.GetValueOrDefault(path);
            var before = staged.TryGetValue(path, out var prior) ? prior.After : original?.Bytes;
            if ((!IsScriptEditInput(path) && !IsTagTablePath(path)) || (text is null && originalSources.Contains(path)))
                throw new InvalidDataException($"'{path}' is not an editable project content file.");
            if (before is null && (!IsContentResource(path) || known.Contains(path) || Path.Exists(project.Resolve(path))))
                throw new InvalidDataException($"The project content destination '{path}' is unavailable.");

            var after = text is null ? null : Encoding.UTF8.GetBytes(text);
            if (after is not null && before is not null && before.AsSpan().StartsWith(Encoding.UTF8.Preamble))
                after = [.. Encoding.UTF8.Preamble, .. after];
            if (after is not null && after.LongLength > EditorProjectSnapshot.MaximumFileSize)
                throw new IOException($"'{path}' exceeds the 32 MiB editor file limit.");
            if (after is null || before is null || !before.AsSpan().SequenceEqual(after))
                changes.Add(new(path, before, after));
        }

        var changed = changes.Select(change => change.Path).ToHashSet(StringComparer.Ordinal);
        var guards = originals.Where(file => !changed.Contains(file.Key) && !staged.ContainsKey(file.Key))
            .Select(file => new EditorProjectGuard(file.Key, file.Value.Bytes))
            .Append(new(EditorProject.MetadataFile, project.MetadataBytes))
            .Append(new(EditorProject.ManifestFile, project.ManifestBytes))
            .ToArray();
        return new(changes, guards, result.Diagnostics, result.EventImports);
    }

    private static bool IsGlobalScriptPath(string path) =>
        path.StartsWith(SourcePrefix, StringComparison.Ordinal)
        && (path.AsSpan(SourcePrefix.Length).StartsWith("Scripts/", StringComparison.OrdinalIgnoreCase)
            || path.Contains("/Scripts/", StringComparison.OrdinalIgnoreCase))
        && (path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase)
            || path.EndsWith(".hmi.js", StringComparison.OrdinalIgnoreCase));

    private static bool IsScriptEditInput(string path) =>
        IsGlobalScriptPath(path) || (path.StartsWith(SourcePrefix, StringComparison.Ordinal)
            && path.EndsWith(".hmi.js", StringComparison.OrdinalIgnoreCase));

    private static bool IsTagTablePath(string path) =>
        path.StartsWith(SourcePrefix, StringComparison.Ordinal)
        && (path.AsSpan(SourcePrefix.Length).StartsWith("HMI tags/", StringComparison.OrdinalIgnoreCase)
            || path.Contains("/HMI tags/", StringComparison.OrdinalIgnoreCase))
        && path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase);

    private static bool IsContentResource(string path) => IsGlobalScriptPath(path) || IsTagTablePath(path);

    private static void MergeContentChanges(
        List<EditorProjectChange> combined,
        IReadOnlyList<EditorProjectChange> content
    )
    {
        foreach (var change in content)
        {
            var index = combined.FindIndex(existing => existing.Path == change.Path);
            if (index < 0)
                combined.Add(change);
            else
                combined[index] = change with { Before = combined[index].Before };
        }
    }

    private static void UpdateContentManifest(EditorProject project, ContentPlan content, List<EditorProjectChange> changes)
    {
        var resources = content.Changes
            .Where(change => IsContentResource(change.Path) && (change.Before is null || change.After is null))
            .ToArray();
        if (resources.Length == 0)
            return;

        var existing = changes.FindIndex(change => change.Path == EditorProject.ManifestFile);
        var manifest = existing < 0 ? project.CloneManifest()
            : JsonNode.Parse(changes[existing].After!)!.AsObject();
        var contents = manifest["contents"]!.AsObject();
        if (contents["resources"] is not JsonArray entries)
        {
            entries = new JsonArray();
            contents["resources"] = entries;
        }
        foreach (var change in resources)
        {
            if (change.After is not null)
                entries.Add(change.Path);
            else
            {
                var match = entries.FirstOrDefault(entry => EditorProject.String(entry) == change.Path);
                if (match is not null)
                    entries.Remove(match);
            }
        }
        var updated = new EditorProjectChange(
            EditorProject.ManifestFile,
            project.ManifestBytes,
            JsonSerializer.SerializeToUtf8Bytes(manifest, BridgeJson)
        );
        if (existing < 0)
            changes.Add(updated);
        else
            changes[existing] = updated;
    }

    private sealed record ContentPlan(
        IReadOnlyList<EditorProjectChange> Changes,
        IReadOnlyList<EditorProjectGuard> Guards,
        EditorDiagnostic[] Diagnostics,
        IReadOnlyDictionary<string, string> EventImports
    );

    private sealed record ContentResult(
        Dictionary<string, string?> Changes,
        EditorDiagnostic[] Diagnostics,
        Dictionary<string, string> EventImports
    );
}
