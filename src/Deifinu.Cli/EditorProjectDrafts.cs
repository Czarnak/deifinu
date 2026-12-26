using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Contracts.Protocol;
using static Deifinu.Cli.ScreenFileCommands;
using static Deifinu.Core.Editor.EditorProject;

namespace Deifinu.Cli;

internal sealed record ScreenDraftProjection(
    string SourcePath,
    string ViewPath,
    EditorProjectScreen? Previous,
    IReadOnlyDictionary<string, byte[]> SourceFiles
);

internal sealed record ScreenDraftPlan(
    IReadOnlyList<EditorProjectChange> Changes,
    IReadOnlyList<EditorProjectGuard> Guards,
    IReadOnlyList<EditorDiagnostic> Diagnostics,
    string? SourcePath,
    string? Hash
);

internal static class EditorProjectDrafts
{
    private static readonly JsonSerializerOptions BridgeJson = new(JsonSerializerDefaults.Web);

    public static bool IsScreenOperation(JsonElement operation) =>
        operation.ValueKind == JsonValueKind.Object
        && operation.TryGetProperty("op", out var field)
        && field.ValueKind == JsonValueKind.String
        && field.GetString() is "createScreen" or "copyScreen" or "renameScreen" or "deleteScreen";

    public static EditorProjectChange? UpdateManifestForEdit(
        EditorProject project,
        IReadOnlyList<string> paths,
        IReadOnlyList<string>? localizedLanguages
    )
    {
        if (paths.Count == 0 && localizedLanguages is not { Count: > 0 })
            return null;

        var manifest = project.CloneManifest();
        if (localizedLanguages is { Count: > 0 } && manifest["languages"] is JsonArray { Count: 0 })
        {
            manifest["languages"] = StringArray(localizedLanguages);
            if (paths.Count == 0)
                return ManifestChange(project, manifest);
        }
        else if (paths.Count == 0)
            return null;

        var sources = (JsonArray)manifest["contents"]!["sources"]!;
        var occupied = project
            .SourceFiles.Concat(project.Baseline.Select(entry => entry.Path))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var path in paths)
        {
            if (
                !path.StartsWith(SourcePrefix, StringComparison.Ordinal)
                || !occupied.Add(path)
                || ExistsIgnoringCase(project.Resolve(path))
            )
            {
                throw Occupied(path);
            }
            sources.Add(path);
        }
        return ManifestChange(project, manifest);
    }

    public static ScreenDraftPlan Plan(
        EditorProject project,
        JsonElement operation,
        string? expectation,
        Func<ScreenDraftProjection, byte[]> projectView
    )
    {
        var viewDirectory = project.Resolve("screens");
        var topLevelViews = Directory.Exists(viewDirectory)
            ? Directory
                .EnumerateFileSystemEntries(viewDirectory)
                .Select(path => "screens/" + Path.GetFileName(path))
            : [];
        var inventory = new
        {
            screens = project.Screens.Select(screen => new
            {
                screen.SourcePath,
                screen.ViewPath,
                screen.View.Name,
            }),
            sources = project.SourceFiles,
            resources = project.ResourcePaths,
            baseline = project.Baseline.Select(entry => entry.Path),
            drafts = project.Drafts,
            occupied = project
                .SnapshotPaths()
                .Concat(topLevelViews)
                .Distinct(StringComparer.Ordinal),
        };
        var prepared = Run<PreparedChange>(new { inventory, command = operation });
        var before = prepared.PackageFiles.ToDictionary(
            file => file.Suffix,
            file => EditorFile.Read(project.Resolve(file.Path)) with { Name = file.Path },
            StringComparer.Ordinal
        );
        var oldMain = before.GetValueOrDefault(ScreenSuffix);
        var hash = oldMain is null
            ? null
            : ScreenPackage.Fingerprint(
                oldMain.Bytes,
                before.GetValueOrDefault(TextSuffix)?.Bytes,
                before.GetValueOrDefault(FontSuffix)?.Bytes,
                before.GetValueOrDefault(EventSuffix)?.Bytes,
                before.GetValueOrDefault(TriggerSuffix)?.Bytes
            );
        if (
            expectation is not null
            && !string.Equals(hash, expectation, StringComparison.OrdinalIgnoreCase)
        )
        {
            throw new EditorProjectException(
                "stale_hash",
                "The source screen or its text library changed. Read it again before editing."
            );
        }

        var previousRecord = prepared.Previous;
        var previous = previousRecord is null
            ? null
            : project.Screens.Single(screen => screen.SourcePath == previousRecord.SourcePath);
        var inputs = before.Values.ToDictionary(file => file.Name, StringComparer.Ordinal);
        foreach (var reference in prepared.References)
        {
            inputs.Add(reference, EditorFile.Read(project.Resolve(reference)));
        }
        var planned = Run<PlannedChange>(
            new
            {
                inventory,
                command = operation,
                prepared,
                files = inputs.ToDictionary(entry => entry.Key, entry => entry.Value.Text),
            }
        );
        if (planned.Edits.Count == 0)
        {
            return new([], [], planned.Diagnostics, planned.SourcePath, hash);
        }

        var guards = new List<EditorProjectGuard>();
        foreach (var path in planned.Guards)
        {
            if (inputs.TryGetValue(path, out var file))
            {
                guards.Add(new(path, file.Bytes));
            }
            else if (previous is not null && path == previous.ViewPath)
            {
                guards.Add(new(path, previous.ReadViewVersion(project)));
            }
            else
            {
                var name = project.Resolve(path);
                if (ExistsIgnoringCase(name))
                {
                    var target =
                        planned.SourcePath is not null
                        && path.StartsWith(
                            SourcePrefix + planned.SourcePath[..^ScreenSuffix.Length] + ".screen.",
                            StringComparison.OrdinalIgnoreCase
                        );
                    throw target
                        ? Occupied(path)
                        : new EditorProjectException(
                            "untracked_screen_companion",
                            $"The retained screen package does not declare '{path}'."
                        );
                }
                guards.Add(new(path, null));
            }
        }

        var changes = new List<EditorProjectChange>();
        var projectionFiles = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        foreach (var edit in planned.Edits)
        {
            if (edit.CopyFrom is null && edit.Text is null)
            {
                changes.Add(new(edit.Path, inputs[edit.Path].Bytes, null));
                continue;
            }

            if (ExistsIgnoringCase(project.Resolve(edit.Path)))
            {
                throw Occupied(edit.Path);
            }
            var old = edit.CopyFrom is { } copyFrom ? inputs[copyFrom] : null;
            var bytes = edit.Text is { } text
                ? old?.WithText(text, []).Bytes ?? Encoding.UTF8.GetBytes(text)
                : old!.Bytes;
            changes.Add(new(edit.Path, null, bytes));
            projectionFiles.Add(edit.Path[SourcePrefix.Length..], bytes);
        }

        if (planned.SourcePath is { } sourcePath && planned.ViewPath is { } viewPath)
        {
            var replacing = previous is not null && previous.ViewPath == viewPath;
            if (!replacing && ExistsIgnoringCase(project.Resolve(viewPath)))
            {
                throw Occupied(viewPath);
            }
            var view = projectView(new(sourcePath, viewPath, previous, projectionFiles));
            changes.Add(new(viewPath, replacing ? previous!.ReadViewVersion(project) : null, view));
            var stem = sourcePath[..^ScreenSuffix.Length];
            hash = ScreenPackage.Fingerprint(
                projectionFiles[sourcePath],
                projectionFiles.GetValueOrDefault(stem + TextSuffix),
                projectionFiles.GetValueOrDefault(stem + FontSuffix),
                projectionFiles.GetValueOrDefault(stem + EventSuffix),
                projectionFiles.GetValueOrDefault(stem + TriggerSuffix)
            );
        }
        else if (previous is not null)
        {
            changes.Add(new(previous.ViewPath, previous.ReadViewVersion(project), null));
            hash = null;
        }

        var manifest = project.CloneManifest();
        var contents = (JsonObject)manifest["contents"]!;
        contents["sources"] = StringArray(planned.Sources);
        contents["screens"] = StringArray(planned.Views);
        changes.Add(ManifestChange(project, manifest));
        changes.Add(
            new(MetadataFile, project.MetadataBytes, project.SerializeDrafts(planned.Drafts))
        );
        return new(changes, guards, planned.Diagnostics, planned.SourcePath, hash);
    }

    private static T Run<T>(object parameters)
        where T : class
    {
        var response = JsonSerializer.Deserialize<LifecycleResponse<T>>(
            EditorScriptHost.ProjectScreenLifecycle(
                JsonSerializer.Serialize(parameters, BridgeJson)
            ),
            BridgeJson
        );
        if (response?.Error is { } error)
        {
            throw new EditorProjectException(error.Code, error.Message);
        }
        return response?.Result
            ?? throw new InvalidOperationException(
                "The CLI editor returned an invalid project screen response."
            );
    }

    private static JsonArray StringArray(IEnumerable<string> paths) =>
        new(paths.Select(path => (JsonNode?)JsonValue.Create(path)).ToArray());

    private static EditorProjectChange ManifestChange(EditorProject project, JsonObject manifest) =>
        new(
            ManifestFile,
            project.ManifestBytes,
            Encoding.UTF8.GetBytes(ProtocolJson.Serialize(manifest))
        );

    private static EditorProjectException Occupied(string path) =>
        new("screen_path_exists", $"The screen package path '{path}' is already in use.");

    private static bool ExistsIgnoringCase(string fullPath)
    {
        if (Path.Exists(fullPath))
        {
            return true;
        }
        var directory = Path.GetDirectoryName(fullPath)!;
        var leaf = Path.GetFileName(fullPath);
        return Directory.Exists(directory)
            && Directory
                .EnumerateFileSystemEntries(directory)
                .Any(path =>
                    Path.GetFileName(path).Equals(leaf, StringComparison.OrdinalIgnoreCase)
                );
    }

    private sealed record ScreenRecord(string SourcePath, string ViewPath, string Name);

    private sealed record PackageFile(string Suffix, string Path);

    private sealed record PreparedChange(
        ScreenRecord? Previous,
        IReadOnlyList<PackageFile> PackageFiles,
        IReadOnlyList<string> References
    );

    private sealed record FileEdit(string Path, string? CopyFrom, string? Text);

    private sealed record PlannedChange(
        string? SourcePath,
        string? ViewPath,
        IReadOnlyList<EditorDiagnostic> Diagnostics,
        IReadOnlyList<FileEdit> Edits,
        IReadOnlyList<string> Guards,
        IReadOnlyList<string> Sources,
        IReadOnlyList<string> Views,
        IReadOnlyList<EditorProjectDraft> Drafts
    );

    private sealed record LifecycleError(string Code, string Message);

    private sealed record LifecycleResponse<T>(T? Result, LifecycleError? Error);
}
