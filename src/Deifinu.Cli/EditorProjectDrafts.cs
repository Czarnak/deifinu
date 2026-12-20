using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Deifinu.Contracts.Protocol;
using static Deifinu.Core.Editor.EditorProject;
using static Deifinu.Cli.ScreenFileCommands;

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
    private const string EventSuffix = ".screen.VirtualEventModule.hmi.js";
    private const string TriggerSuffix = ".screen.VirtualTriggerModule.hmi.js";
    private static readonly string[] PackageSuffixes =
    [
        ScreenSuffix,
        TextSuffix,
        ".screen.FontLibrary.hmi.yml",
        EventSuffix,
        TriggerSuffix,
    ];

    public static bool IsScreenOperation(JsonElement operation) =>
        Field(operation, "op")
            is "createScreen"
                or "copyScreen"
                or "renameScreen"
                or "deleteScreen";

    public static EditorProjectChange AddSourceFiles(
        EditorProject project,
        IReadOnlyList<string> paths
    )
    {
        var manifest = project.CloneManifest();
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
                throw new EditorProjectException(
                    "screen_path_exists",
                    $"The screen package path '{path}' is already in use."
                );
            }
            sources.Add(path);
        }
        return ManifestChange(project, manifest);
    }

    public static ScreenDraftPlan Plan(
        EditorProject project,
        JsonElement operation,
        string? expectation,
        Func<string?, string, EditorFile?, int, int, BridgeResult> changeIdentity,
        Func<ScreenDraftProjection, byte[]> projectView
    )
    {
        var op = Field(operation, "op");
        var previous =
            op == "createScreen" ? null : project.FindScreen(Required(operation, "screen"));
        var removing = op is "renameScreen" or "deleteScreen";
        if (previous is not null && removing && !project.IsDraft(previous))
        {
            throw new EditorProjectException(
                "protected_screen",
                $"Screen '{previous.View.Name}' comes from TIA. Rename or delete it in TIA and read the project again."
            );
        }

        var before = previous is null ? [] : ReadPackage(project, previous);
        var oldMain = before.GetValueOrDefault(ScreenSuffix);
        var hash = oldMain is null
            ? null
            : Fingerprint(
                oldMain.Bytes,
                before.GetValueOrDefault(TextSuffix)?.Bytes,
                before.GetValueOrDefault(EventSuffix)?.Bytes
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

        var name = op == "deleteScreen" ? null : Required(operation, "name");
        var width = previous is null ? Dimension(operation, "width") : 0;
        var height = previous is null ? Dimension(operation, "height") : 0;
        if (op == "renameScreen" && name == previous!.View.Name)
        {
            return new([], [], [], previous.SourcePath, hash);
        }
        if (
            op == "renameScreen"
            && string.Equals(name, previous!.View.Name, StringComparison.OrdinalIgnoreCase)
        )
        {
            throw new EditorProjectException(
                "case_only_screen_rename",
                "The old and new names identify the same Windows path. Use an intermediate screen name."
            );
        }

        var result = name is null
            ? null
            : changeIdentity(previous?.View.Name, name, oldMain, width, height);
        if (result?.Diagnostics?.Any(diagnostic => diagnostic.Severity == "error") == true)
        {
            return new([], [], result.Diagnostics, previous?.SourcePath, hash);
        }
        if (name is not null && (result?.Source is null || result.Diagnostics is null))
        {
            throw new InvalidOperationException(
                "The CLI editor returned an invalid screen identity response."
            );
        }

        var guards = new List<EditorProjectGuard>();
        if (previous is not null)
        {
            GuardMissingCompanions(project, previous, before, guards);
        }
        if (removing)
        {
            var original = project
                .Baseline.Select(entry => entry.Path)
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            if (before.Values.Any(file => original.Contains(file.Name)))
            {
                throw new EditorProjectException(
                    "protected_screen",
                    "The screen package includes captured TIA files."
                );
            }
            CheckReferences(project, previous!, before, name is not null, guards);
        }
        else if (previous is not null)
        {
            CheckOwnScripts(previous, before);
            guards.AddRange(
                before.Values.Select(file => new EditorProjectGuard(file.Name, file.Bytes))
            );
            guards.Add(new(previous.ViewPath, previous.ReadViewVersion(project)));
        }

        var manifest = project.CloneManifest();
        var contents = (JsonObject)manifest["contents"]!;
        var sources = (JsonArray)contents["sources"]!;
        var views = (JsonArray)contents["screens"]!;
        var drafts = project.Drafts.ToList();
        var changes = new List<EditorProjectChange>();
        var sourcePath = (string?)null;

        if (name is not null)
        {
            var directory = SelectDirectory(project, operation, previous, op == "renameScreen");
            var stem = directory.Length == 0 ? name : directory + "/" + name;
            sourcePath = stem + ScreenSuffix;
            var viewPath = removing ? previous!.ViewPath : AllocateViewPath(project);
            var after = before.ToDictionary(entry => entry.Key, entry => entry.Value.Bytes);
            after[ScreenSuffix] = oldMain?.WithText(result!.Source!, []).Bytes
                ?? Encoding.UTF8.GetBytes(result!.Source!);
            var projectionFiles = new Dictionary<string, byte[]>(StringComparer.Ordinal);
            if (
                project.Screens.Any(screen =>
                    (!removing || !ReferenceEquals(screen, previous))
                    && string.Equals(screen.View.Name, name, StringComparison.OrdinalIgnoreCase)
                    && string.Equals(
                        DeviceOf(screen.SourcePath),
                        DeviceOf(sourcePath),
                        StringComparison.OrdinalIgnoreCase
                    )
                )
            )
            {
                throw new EditorProjectException(
                    "duplicate_screen",
                    $"A screen named '{name}' already exists on this device."
                );
            }

            var occupied = project
                .SourceFiles.Concat(project.Baseline.Select(entry => entry.Path))
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            // Reserve all companion paths, including ones this package doesn't contain.
            foreach (var suffix in PackageSuffixes)
            {
                var target = SourcePrefix + stem + suffix;
                if (occupied.Contains(target) || ExistsIgnoringCase(project.Resolve(target)))
                {
                    throw new EditorProjectException(
                        "screen_path_exists",
                        $"The screen package path '{target}' is already in use."
                    );
                }
                if (!after.TryGetValue(suffix, out var bytes))
                {
                    guards.Add(new(target, null));
                    continue;
                }

                changes.Add(new(target, null, bytes));
                projectionFiles.Add(stem + suffix, bytes);
                var oldPath = removing ? before.GetValueOrDefault(suffix)?.Name : null;
                SetEntry(sources, oldPath, target);
            }

            var view = projectView(new(sourcePath, viewPath, previous, projectionFiles));
            changes.Add(new(viewPath, removing ? previous!.ReadViewVersion(project) : null, view));
            if (removing)
            {
                drafts[drafts.IndexOf(new(previous!.SourcePath, viewPath))] = new(
                    sourcePath,
                    viewPath
                );
            }
            else
            {
                SetEntry(views, null, viewPath);
                drafts.Add(new(sourcePath, viewPath));
            }
            hash = Fingerprint(
                after[ScreenSuffix],
                after.GetValueOrDefault(TextSuffix),
                after.GetValueOrDefault(EventSuffix)
            );
        }
        else
        {
            changes.Add(new(previous!.ViewPath, previous.ReadViewVersion(project), null));
            SetEntry(views, previous.ViewPath, null);
            drafts.Remove(new(previous.SourcePath, previous.ViewPath));
            hash = null;
        }

        if (removing)
        {
            foreach (var old in before.Values)
            {
                changes.Add(new(old.Name, old.Bytes, null));
                if (name is null)
                {
                    SetEntry(sources, old.Name, null);
                }
            }
        }
        changes.Add(ManifestChange(project, manifest));
        changes.Add(new(MetadataFile, project.MetadataBytes, project.SerializeDrafts(drafts)));
        return new(changes, guards, result?.Diagnostics ?? [], sourcePath, hash);
    }

    private static EditorProjectChange ManifestChange(EditorProject project, JsonObject manifest) =>
        new(
            ManifestFile,
            project.ManifestBytes,
            Encoding.UTF8.GetBytes(ProtocolJson.Serialize(manifest))
        );

    private static Dictionary<string, EditorFile> ReadPackage(
        EditorProject project,
        EditorProjectScreen screen
    )
    {
        var main = SourcePrefix + screen.SourcePath;
        var stem = main[..^ScreenSuffix.Length];
        var sources = (JsonArray)project.Contents["sources"]!;
        var resources = (project.Contents["resources"] as JsonArray)
            ?.Select(String)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var package = new Dictionary<string, EditorFile>(StringComparer.Ordinal);
        foreach (var path in sources.Select(String).OfType<string>())
        {
            if (!path.StartsWith(stem + ".screen.", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var suffix = PackageSuffixes.SingleOrDefault(value =>
                path.AsSpan(stem.Length).Equals(value, StringComparison.OrdinalIgnoreCase)
            );
            if (suffix is null || resources?.Contains(path) == true)
            {
                throw new EditorProjectException(
                    "unsupported_screen_companion",
                    $"The screen package contains an unsupported or shared file '{path}'."
                );
            }
            package.Add(suffix, EditorFile.Read(project.Resolve(path)) with { Name = path });
        }
        if (!package.ContainsKey(ScreenSuffix))
        {
            throw new InvalidDataException("The screen package has no primary source.");
        }
        return package;
    }

    private static void GuardMissingCompanions(
        EditorProject project,
        EditorProjectScreen screen,
        Dictionary<string, EditorFile> package,
        List<EditorProjectGuard> guards
    )
    {
        var stem = SourcePrefix + screen.SourcePath[..^ScreenSuffix.Length];
        foreach (var suffix in PackageSuffixes.Where(suffix => !package.ContainsKey(suffix)))
        {
            var path = stem + suffix;
            if (ExistsIgnoringCase(project.Resolve(path)))
            {
                throw new EditorProjectException(
                    "untracked_screen_companion",
                    $"The retained screen package does not declare '{path}'."
                );
            }
            guards.Add(new(path, null));
        }
    }

    private static string SelectDirectory(
        EditorProject project,
        JsonElement operation,
        EditorProjectScreen? previous,
        bool rename
    )
    {
        if (operation.TryGetProperty("directory", out _))
        {
            var directory = Required(operation, "directory").Replace('\\', '/');
            _ = project.Resolve(SourcePrefix + directory);
            if (
                rename
                || !directory.Split('/').Contains("Screens", StringComparer.OrdinalIgnoreCase)
            )
            {
                throw new EditorProjectException(
                    "invalid_screen_directory",
                    "Choose a directory under the device's Screens folder for a new screen or copy."
                );
            }
            if (
                previous is not null
                && !string.Equals(
                    DeviceOf(directory + "/screen"),
                    DeviceOf(previous.SourcePath),
                    StringComparison.OrdinalIgnoreCase
                )
            )
            {
                throw new EditorProjectException(
                    "cross_device_copy",
                    "Copy the screen within the device where its references were captured."
                );
            }
            return directory;
        }

        if (previous is not null)
        {
            return DirectoryOf(previous.SourcePath);
        }

        var devices = project
            .Screens.Select(screen => ScreensRoot(screen.SourcePath))
            .Where(directory => directory is not null)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();
        return devices switch
        {
            [] => "Screens",
            [var directory] => directory!,
            _ => throw new EditorProjectException(
                "ambiguous_screen_directory",
                "The project has multiple HMI devices. Specify the new screen's source directory."
            ),
        };
    }

    private static string DeviceOf(string path) =>
        ScreensRoot(path) is { } root ? DirectoryOf(root) : "";

    private static string? ScreensRoot(string path) => SectionRoot(path, "Screens");

    private static string? SectionRoot(string path, string section)
    {
        var parts = path.Split('/');
        var index = Array.FindIndex(parts, 0, parts.Length - 1, part =>
            part.Equals(section, StringComparison.OrdinalIgnoreCase)
        );
        return index < 0 ? null : string.Join('/', parts.AsSpan(0, index + 1).ToArray());
    }

    private static string DirectoryOf(string path)
    {
        var slash = path.LastIndexOf('/');
        return slash < 0 ? "" : path[..slash];
    }

    private static void CheckOwnScripts(
        EditorProjectScreen screen,
        Dictionary<string, EditorFile> package
    )
    {
        foreach (var suffix in new[] { EventSuffix, TriggerSuffix })
        {
            if (
                package.TryGetValue(suffix, out var script)
                && ScriptMentions(script.Text, screen.View.Name)
            )
            {
                throw Referenced(screen, script.Name);
            }
        }
    }

    private static void CheckReferences(
        EditorProject project,
        EditorProjectScreen screen,
        Dictionary<string, EditorFile> package,
        bool rename,
        List<EditorProjectGuard> guards
    )
    {
        if (rename)
        {
            CheckOwnScripts(screen, package);
        }
        var ownPaths = package
            .Values.Select(file => file.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var name = Regex.Escape(screen.View.Name);
        var knownReference = new Regex(
            "^[ \\t]*Screen:[ \\t]*[\\x22']?" + name + "[\\x22']?[ \\t]*(?:#.*)?\\r?$",
            RegexOptions.IgnoreCase
                | RegexOptions.CultureInvariant
                | RegexOptions.Multiline
                | RegexOptions.NonBacktracking
        );
        if (rename && knownReference.IsMatch(package[ScreenSuffix].Text))
        {
            throw Referenced(screen, package[ScreenSuffix].Name);
        }

        var device = DeviceOf(screen.SourcePath);
        foreach (var path in project.SourceFiles)
        {
            var script = path.EndsWith(".hmi.js", StringComparison.OrdinalIgnoreCase);
            var relative = path[SourcePrefix.Length..];
            var section = ScreensRoot(relative)
                ?? (script ? SectionRoot(relative, "Scripts") : null);
            if (
                ownPaths.Contains(path)
                || (!script && !path.EndsWith(ScreenSuffix, StringComparison.OrdinalIgnoreCase))
                || (
                    section is not null
                    && !string.Equals(
                        DirectoryOf(section),
                        device,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
            )
            {
                continue;
            }

            var input = EditorFile.Read(project.Resolve(path));
            if (
                script
                    ? ScriptMentions(input.Text, screen.View.Name)
                    : knownReference.IsMatch(input.Text)
                        || ContainsQualifiedReference(input.Text, screen.View.Name)
            )
            {
                throw Referenced(screen, path);
            }
            guards.Add(new(path, input.Bytes));
        }
    }

    private static bool ScriptMentions(string text, string name) =>
        text.Contains($"\"{name}\"", StringComparison.OrdinalIgnoreCase)
        || text.Contains($"'{name}'", StringComparison.OrdinalIgnoreCase)
        || text.Contains($"`{name}`", StringComparison.OrdinalIgnoreCase)
        || ContainsQualifiedReference(text, name);

    private static bool ContainsQualifiedReference(string text, string name)
    {
        var prefix = name + ".Layers.";
        for (var start = 0; start < text.Length; )
        {
            var found = text.IndexOf(prefix, start, StringComparison.OrdinalIgnoreCase);
            if (found < 0)
            {
                return false;
            }
            if (
                found == 0
                || (!char.IsLetterOrDigit(text[found - 1]) && text[found - 1] is not ('_' or '-'))
            )
            {
                return true;
            }
            start = found + prefix.Length;
        }
        return false;
    }

    private static EditorProjectException Referenced(EditorProjectScreen screen, string location) =>
        new(
            "screen_referenced",
            $"'{location}' may refer to screen '{screen.View.Name}'. Resolve that reference before changing the screen name or deleting it."
        );

    private static string AllocateViewPath(EditorProject project)
    {
        var used = project
            .Screens.Select(screen => screen.ViewPath)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        for (var index = 1; ; index++)
        {
            var path = "screens/" + index.ToString("D4", CultureInfo.InvariantCulture) + ".json";
            if (!used.Contains(path) && !ExistsIgnoringCase(project.Resolve(path)))
            {
                return path;
            }
        }
    }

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

    private static void SetEntry(JsonArray entries, string? before, string? after)
    {
        if (before is null)
        {
            entries.Add(after);
            return;
        }
        for (var index = 0; index < entries.Count; index++)
        {
            if (before != String(entries[index]))
            {
                continue;
            }
            if (after is null)
            {
                entries.RemoveAt(index);
            }
            else
            {
                entries[index] = after;
            }
            return;
        }
        throw new InvalidDataException($"The project manifest does not contain '{before}'.");
    }

    private static string? Field(JsonElement operation, string name) =>
        operation.ValueKind == JsonValueKind.Object
        && operation.TryGetProperty(name, out var field)
        && field.ValueKind == JsonValueKind.String
            ? field.GetString()
            : null;

    private static string Required(JsonElement operation, string name) =>
        Field(operation, name) is { Length: > 0 } value
            ? value
            : throw new EditorProjectException(
                "invalid_screen_operation",
                $"Supply '{name}' for the screen operation."
            );

    private static int Dimension(JsonElement operation, string name) =>
        operation.TryGetProperty(name, out var field)
        && field.ValueKind == JsonValueKind.Number
        && field.TryGetInt32(out var value)
        && value > 0
            ? value
            : throw new EditorProjectException(
                "invalid_screen_size",
                $"'{name}' must be a positive whole number of pixels."
            );
}
