using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Editor;

internal sealed record EditorProjectScreen(
    string ViewPath,
    string SourcePath,
    VciScreenView View,
    string ViewHash
)
{
    public byte[] ReadViewVersion(EditorProject project)
    {
        var bytes = EditorProject.ReadProjectJsonBytes(project.Resolve(ViewPath));
        if (!Convert.ToHexString(SHA256.HashData(bytes)).Equals(ViewHash, StringComparison.Ordinal))
        {
            throw new EditorProjectException(
                "stale_view",
                $"Screen view '{ViewPath}' changed. Read the project again before editing."
            );
        }
        return bytes;
    }
}

internal sealed record EditorProjectBaseline(string Path, string Hash);

internal sealed record EditorProjectDraft(string SourcePath, string ViewPath);

internal sealed class EditorProject(
    string root,
    string name,
    JsonObject manifest,
    byte[] manifestBytes,
    IReadOnlyList<EditorProjectScreen> screens,
    IReadOnlyList<string> sourceFiles,
    IReadOnlyList<EditorProjectBaseline> baseline,
    IReadOnlyList<EditorProjectDraft> drafts,
    byte[]? metadataBytes
)
{
    internal const string ManifestFile = "bundle.json";
    internal const string MetadataFile = ".editor/project.json";
    internal const string SourcePrefix = "source/";
    private const string ScreenSuffix = ".screen.hmi.yml";
    private const string BaselineFolder = ".editor/baseline/";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public string Root { get; } = root;
    public string Name { get; } = name;
    public JsonObject Contents { get; } = (JsonObject)manifest["contents"]!;
    public byte[] ManifestBytes { get; } = manifestBytes;
    public byte[] MetadataBytes =>
        metadataBytes ?? throw new InvalidOperationException("The project has no editor metadata.");
    public IReadOnlyList<EditorProjectScreen> Screens { get; } = screens;
    public IReadOnlyList<string> SourceFiles { get; } = sourceFiles;
    public IReadOnlyList<string> ResourcePaths => OptionalPaths(Contents, "resources");
    public IReadOnlyList<EditorProjectBaseline> Baseline { get; } = baseline;
    public IReadOnlyList<EditorProjectDraft> Drafts { get; } = drafts;

    public JsonObject CloneManifest() => (JsonObject)manifest.DeepClone();

    public bool IsDraft(EditorProjectScreen screen) =>
        Drafts.Contains(new(screen.SourcePath, screen.ViewPath));

    public byte[] SerializeDrafts(IReadOnlyList<EditorProjectDraft> edited) =>
        JsonSerializer.SerializeToUtf8Bytes(new Metadata(2, Baseline, edited), Json);

    public static string RequireProjectRoot(string path)
    {
        var root = EditorProjectPaths.FullPath(path);
        var metadata = EditorProjectPaths.Resolve(root, MetadataFile);
        if (!File.Exists(metadata))
        {
            EditorProjectTransaction.RecoverMissingMetadata(root);
        }
        if (!File.Exists(metadata))
        {
            throw new InvalidDataException(
                "This folder is not an editable project. Create one with project create."
            );
        }

        return root;
    }

    public string Resolve(string path) => EditorProjectPaths.Resolve(Root, path);

    public string ResolveBaseline(string path) => Resolve(BaselineFolder + path);

    public VciWorkspace? ReadWorkspace(IReadOnlyDictionary<string, byte[]?>? pending = null)
    {
        var source = Resolve("source");
        Dictionary<string, byte[]?>? pendingSources = null;
        if (pending is not null)
        {
            pendingSources = new(StringComparer.Ordinal);
            foreach (var (path, bytes) in pending)
            {
                if (!path.StartsWith(SourcePrefix, StringComparison.Ordinal))
                    continue;

                _ = Resolve(path);
                pendingSources.Add(path[SourcePrefix.Length..], bytes);
            }
        }
        if (
            !Directory.Exists(source)
            && pendingSources?.Values.Any(bytes => bytes is not null) != true
        )
        {
            return null;
        }

        var workspace = VciWorkspaceReader.Read(source, pendingSources);
        var sources = SourceFiles.ToHashSet(StringComparer.Ordinal);
        var resources = OptionalPaths(Contents, "resources").ToHashSet(StringComparer.Ordinal);
        return workspace with
        {
            Screens = workspace
                .Screens.Where(screen => sources.Contains(SourcePrefix + screen.Screen.Path))
                .ToArray(),
            TagTables = workspace
                .TagTables.Where(tag => resources.Contains(SourcePrefix + tag.Path))
                .ToArray(),
            GlobalScripts = workspace
                .GlobalScripts.Where(script =>
                    resources.Contains(SourcePrefix + script.Metadata.Path)
                )
                .Select(script =>
                    script.Module is { } module && !resources.Contains(SourcePrefix + module.Path)
                        ? script with
                        {
                            Module = null,
                        }
                        : script
                )
                .ToArray(),
            Sources = workspace
                .Sources.Where(entry => sources.Contains(SourcePrefix + entry.Path))
                .ToArray(),
            Diagnostics = workspace
                .Diagnostics.Where(issue =>
                    issue.Path == "." || sources.Contains(SourcePrefix + issue.Path)
                )
                .ToArray(),
        };
    }

    public EditorProjectScreen FindScreen(string selector)
    {
        var path = selector.Replace('\\', '/');
        if (path.StartsWith(SourcePrefix, StringComparison.OrdinalIgnoreCase))
        {
            path = path[SourcePrefix.Length..];
        }

        if (
            Screens.FirstOrDefault(screen =>
                string.Equals(screen.SourcePath, path, StringComparison.OrdinalIgnoreCase)
            ) is
            { } exact
        )
        {
            return exact;
        }

        return Screens
            .Where(screen => screen.View.Name.Equals(selector, StringComparison.Ordinal))
            .ToArray() switch
        {
            [var screen] => screen,
            [] => throw new EditorProjectException(
                "screen_not_found",
                $"The project has no screen named '{selector}'."
            ),
            _ => throw new EditorProjectException(
                "ambiguous_screen",
                $"More than one screen is named '{selector}'. Select its source path."
            ),
        };
    }

    internal static void ValidateMetadata(string root, byte[] bytes) =>
        ReadMetadata(root, bytes);

    private static Metadata ReadMetadata(string root, byte[] bytes)
    {
        var metadata = ReadJsonContent<Metadata>(bytes);
        if (
            metadata.Version is not (1 or 2)
            || (metadata.Version == 1 && metadata.Drafts is { Count: > 0 })
            || (metadata.Version == 2 && metadata.Drafts is null)
            || metadata.Baseline is null
            || metadata.Baseline.Any(source =>
                source?.Path is not { } path
                || !path.StartsWith(SourcePrefix, StringComparison.Ordinal)
                || source.Hash is not { Length: 64 } hash
                || !hash.All(Uri.IsHexDigit)
            )
        )
        {
            throw new InvalidDataException(
                "The editable project metadata is unsupported or incomplete."
            );
        }

        foreach (var original in metadata.Baseline)
        {
            _ = EditorProjectPaths.Resolve(root, original.Path);
        }

        var originals = metadata
            .Baseline.Select(entry => entry.Path)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (originals.Count != metadata.Baseline.Count)
        {
            throw new InvalidDataException(
                "The editable project lists a baseline path more than once."
            );
        }

        var drafts = new HashSet<EditorProjectDraft>();
        foreach (var draft in metadata.Drafts ?? [])
        {
            if (
                draft?.SourcePath is not { Length: > 0 }
                || draft.ViewPath is not { Length: > 0 }
                || originals.Contains(SourcePrefix + draft.SourcePath)
                || !drafts.Add(draft)
            )
            {
                throw new InvalidDataException(
                    "The editable project draft metadata does not match the retained screens."
                );
            }
            _ = EditorProjectPaths.Resolve(root, SourcePrefix + draft.SourcePath);
            _ = EditorProjectPaths.Resolve(root, draft.ViewPath);
        }

        return metadata;
    }

    public static EditorProject Open(
        string root,
        IReadOnlyDictionary<string, byte[]?>? pending = null
    )
    {
        var metadataPath = EditorProjectPaths.Resolve(root, MetadataFile);
        var bytes = ReadProjectJsonVersion(MetadataFile, metadataPath, pending);
        var metadata = ReadMetadata(root, bytes);
        var project = OpenBundle(root, metadata.Baseline, metadata.Drafts, bytes, pending);
        var screens = project
            .Screens.Select(screen => new EditorProjectDraft(screen.SourcePath, screen.ViewPath))
            .ToHashSet();
        if (project.Drafts.Any(draft => !screens.Contains(draft)))
        {
            throw new InvalidDataException(
                "The editable project draft metadata does not match the retained screens."
            );
        }

        return project;
    }

    public static EditorProject Create(string destinationPath, string? inputPath)
    {
        using var intake = PrepareIntake(destinationPath, inputPath);
        return intake.Publish(new Dictionary<string, byte[]>());
    }

    public static EditorProjectIntake PrepareIntake(string destinationPath, string? inputPath)
    {
        var destination = EditorProjectPaths.FullPath(destinationPath);
        if (
            !destination.EndsWith(".deifinu", StringComparison.OrdinalIgnoreCase)
            || Path.Exists(destination)
        )
        {
            throw new IOException("Choose a new project directory ending in .deifinu.");
        }

        var input = inputPath is null ? null : EditorProjectPaths.FullPath(inputPath);
        if (
            input is not null
            && (!Directory.Exists(input) || EditorProjectPaths.IsInside(input, destination))
        )
        {
            throw new IOException("Choose an existing export folder and a destination outside it.");
        }

        var parent = Path.GetDirectoryName(destination)
            ?? throw new IOException("Choose a project directory below the drive root.");
        Directory.CreateDirectory(parent);
        var stage = Directory.CreateDirectory(
            Path.Combine(parent, $".deifinu-project-{Guid.NewGuid():N}")
        );
        try
        {
            var stagedProject = Path.Combine(stage.FullName, "project.deifinu");
            var bundle = input is not null && File.Exists(EditorProjectPaths.Resolve(input, ManifestFile));
            IReadOnlySet<string>? workspacePaths = null;
            if (input is null)
            {
                CreateEmptyBundle(stagedProject, Path.GetFileNameWithoutExtension(destination));
            }
            else if (bundle)
            {
                CopyBundle(input, stagedProject);
            }
            else
            {
                workspacePaths = EditorProjectIntake.WorkspacePaths(input).ToHashSet(StringComparer.Ordinal);
                var export = VciSessionDocument.Read(input);
                export.Write(
                    stagedProject,
                    export.Screens.Select(screen => screen.Path).ToArray(),
                    []
                );
            }

            var project = OpenBundle(stagedProject, []);
            var baseline = new List<EditorProjectBaseline>();
            foreach (var path in project.SourceFiles)
            {
                var target = project.ResolveBaseline(path);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                File.Copy(project.Resolve(path), target);
                baseline.Add(new(path, HashFile(target)));
            }

            Directory.CreateDirectory(project.Resolve(".editor"));
            var metadata = JsonSerializer.SerializeToUtf8Bytes(new Metadata(1, baseline), Json);
            File.WriteAllBytes(project.Resolve(MetadataFile), metadata);
            return new EditorProjectIntake(stage, Open(stagedProject), destination, input, workspacePaths);
        }
        catch
        {
            stage.Delete(recursive: true);
            throw;
        }
    }

    internal EditorProject AtRoot(string destination) =>
        new(destination, Name, CloneManifest(), ManifestBytes, Screens, SourceFiles, Baseline, Drafts, MetadataBytes);

    public static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexStringLower(SHA256.HashData(stream));
    }

    private static EditorProject OpenBundle(
        string root,
        IReadOnlyList<EditorProjectBaseline> baseline,
        IReadOnlyList<EditorProjectDraft>? drafts = null,
        byte[]? metadata = null,
        IReadOnlyDictionary<string, byte[]?>? pending = null
    )
    {
        var manifestBytes = ReadProjectJsonVersion(
            ManifestFile,
            EditorProjectPaths.Resolve(root, ManifestFile),
            pending
        );
        var manifest = ReadJsonContent<JsonObject>(manifestBytes);
        if (
            String(manifest["schemaVersion"]) is not ("0.2" or "0.3" or "0.4" or "0.5" or "0.6")
            || manifest["source"] is not JsonObject source
            || String(source["tiaVersion"]) != "V21.1"
            || String(manifest["name"]) is not { Length: > 0 } name
            || manifest["contents"] is not JsonObject contents
        )
        {
            throw new InvalidDataException(
                "The editor requires a V21.1 bundle with retained source files."
            );
        }

        if (String(manifest["schemaVersion"]) == "0.6")
        {
            EditorFaceplateLinks.Validate(
                contents["faceplates"],
                path => ReadProjectJsonVersion(path, ResolveBundleEntry(root, path), pending)
            );
        }

        var sourceFiles = Paths(contents["sources"], SourcePrefix);
        var resources = OptionalPaths(contents, "resources");
        var views = Paths(contents["screens"]);
        var screens = new List<EditorProjectScreen>(views.Count);
        foreach (var viewPath in views)
        {
            var viewBytes = ReadProjectJsonVersion(
                viewPath,
                ResolveBundleEntry(root, viewPath),
                pending
            );
            var view = ReadJsonContent<VciScreenView>(viewBytes);
            if (
                view.Name is not { Length: > 0 }
                || view.Root is null
                || view.Diagnostics is null
                || view.SourcePath is not { } path
                || !path.EndsWith(ScreenSuffix, StringComparison.OrdinalIgnoreCase)
                || !sourceFiles.Contains(SourcePrefix + path, StringComparer.Ordinal)
            )
            {
                throw new InvalidDataException(
                    "A bundle screen does not identify a retained source file."
                );
            }

            screens.Add(new(viewPath, path, view, Convert.ToHexString(SHA256.HashData(viewBytes))));
        }

        if (
            screens
                .Select(screen => screen.SourcePath)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Count() != screens.Count
        )
        {
            throw new InvalidDataException("Bundle screens must use distinct source paths.");
        }

        var captured = sourceFiles
            .Concat(
                resources.Where(path => path.StartsWith(SourcePrefix, StringComparison.Ordinal))
            )
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();
        foreach (var path in captured)
        {
            _ = EditorProjectPaths.Resolve(root, path);
        }

        return new(
            root,
            name,
            manifest,
            manifestBytes,
            screens,
            captured,
            baseline,
            drafts ?? [],
            metadata
        );
    }

    private static IReadOnlyList<string> OptionalPaths(JsonObject item, string key) =>
        item.ContainsKey(key) ? Paths(item[key]) : [];

    private static IReadOnlyList<string> Paths(JsonNode? node, string? prefix = null)
    {
        if (node is not JsonArray array)
        {
            throw new InvalidDataException("A bundle file list is invalid.");
        }

        var paths = array.Select(path => String(path)).ToArray();
        if (
            paths.Any(path =>
                string.IsNullOrEmpty(path)
                || (prefix is not null && !path.StartsWith(prefix, StringComparison.Ordinal))
            )
            || paths.Distinct(StringComparer.OrdinalIgnoreCase).Count() != paths.Length
        )
        {
            throw new InvalidDataException(
                "A bundle file list contains an invalid or duplicate path."
            );
        }

        return paths.Cast<string>().ToArray();
    }

    internal static string? String(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    internal static T ReadJson<T>(string file) => ReadJson<T>(file, out _);

    private static T ReadJson<T>(string file, out byte[] bytes)
    {
        bytes = ReadProjectJsonBytes(file);
        return ReadJsonContent<T>(bytes);
    }

    private static T ReadJsonContent<T>(ReadOnlySpan<byte> content)
    {
        if (content.StartsWith(Encoding.UTF8.Preamble))
        {
            content = content[Encoding.UTF8.Preamble.Length..];
        }
        return JsonSerializer.Deserialize<T>(content, Json)
            ?? throw new InvalidDataException("A project JSON file is empty.");
    }

    internal static byte[] ReadProjectJsonBytes(string file)
    {
        using var stream = File.OpenRead(file);
        CheckJsonSize(stream.Length);
        var bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        return bytes;
    }

    private static byte[] ReadProjectJsonVersion(
        string path,
        string fullPath,
        IReadOnlyDictionary<string, byte[]?>? pending
    )
    {
        if (pending is null || !pending.TryGetValue(path, out var version))
        {
            return ReadProjectJsonBytes(fullPath);
        }

        if (version is null)
        {
            throw new InvalidDataException($"The edited project still refers to '{path}'.");
        }

        CheckJsonSize(version.Length);
        return version;
    }

    private static void CheckJsonSize(long length)
    {
        if (length > 16 * 1024 * 1024)
        {
            throw new IOException("A project JSON file exceeds the 16 MiB viewer limit.");
        }
    }

    private static void CopyBundle(string source, string destination)
    {
        if (Path.Exists(EditorProjectPaths.Resolve(source, ".editor")))
        {
            throw new IOException("Open the existing editable project with project inspect.");
        }

        var bundle = OpenBundle(source, []);
        foreach (var path in EnumerateBundleEntries(bundle).Distinct(StringComparer.Ordinal))
        {
            var target = ResolveBundleEntry(destination, path);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(ResolveBundleEntry(bundle.Root, path), target);
        }
    }

    internal void CopyRenderBundle(string destination)
    {
        var views = Screens.ToDictionary(screen => screen.ViewPath, StringComparer.Ordinal);
        foreach (var path in EnumerateBundleEntries(this).Distinct(StringComparer.Ordinal))
        {
            var target = ResolveBundleEntry(destination, path);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            if (path == ManifestFile)
                File.WriteAllBytes(target, ManifestBytes);
            else if (views.TryGetValue(path, out var view))
                File.WriteAllBytes(target, view.ReadViewVersion(this));
            else
                File.Copy(ResolveBundleEntry(Root, path), target);
        }
    }

    internal static IEnumerable<string> EnumerateBundleEntries(EditorProject bundle)
    {
        yield return ManifestFile;
        foreach (var path in ReferencedEntries(bundle))
        {
            yield return path;
        }

        // Retain accompanying data already supported by the bundle picker, such as downloaded scenarios.
        foreach (
            var top in new[]
            {
                "source",
                "screens",
                "reports",
                "scenarios",
                "faceplates",
                "graphics",
                "lists",
            }
        )
        {
            var directory = bundle.Resolve(top);
            if (!Directory.Exists(directory))
            {
                continue;
            }

            var options = new EnumerationOptions
            {
                RecurseSubdirectories = true,
                AttributesToSkip = FileAttributes.ReparsePoint,
                IgnoreInaccessible = false,
            };
            foreach (var file in Directory.EnumerateFiles(directory, "*", options))
            {
                yield return Path.GetRelativePath(bundle.Root, file).Replace('\\', '/');
            }
        }
    }

    internal static bool IsFaceplateDefinitionPath(string path) =>
        path.StartsWith("faceplates/", StringComparison.OrdinalIgnoreCase)
        && path.EndsWith("/definition.json", StringComparison.OrdinalIgnoreCase);

    internal IEnumerable<string> SnapshotPaths() =>
        EnumerateBundleEntries(this)
            .Concat(Baseline.Select(entry => BaselineFolder + entry.Path))
            .Append(MetadataFile)
            .Distinct(StringComparer.Ordinal);

    internal static IEnumerable<string> ReferencedEntries(EditorProject bundle)
    {
        var contents = bundle.Contents;
        foreach (
            var path in bundle
                .Screens.Select(screen => screen.ViewPath)
                .Concat(Paths(contents["sources"]))
                .Concat(Paths(contents["scenarios"]))
                .Concat(OptionalPaths(contents, "resources"))
        )
        {
            yield return path;
        }

        if (contents["faceplates"] is not JsonArray faceplates)
        {
            throw new InvalidDataException("A bundle faceplate list is invalid.");
        }

        foreach (var faceplate in faceplates)
        {
            if (faceplate is not JsonObject definition)
            {
                throw new InvalidDataException("A bundle faceplate reference is invalid.");
            }

            yield return RequireReference(definition["path"]);
            foreach (var companion in OptionalPaths(definition, "files"))
            {
                yield return companion;
            }
        }

        foreach (var key in new[] { "inventory", "graphics", "lists" })
        {
            if (contents.ContainsKey(key))
            {
                yield return RequireReference(contents[key]);
            }
        }

        if (contents.ContainsKey("graphics"))
        {
            var path = RequireReference(contents["graphics"]);
            var index = ReadJson<JsonObject>(ResolveBundleEntry(bundle.Root, path));
            if (index["graphics"] is not JsonArray graphics)
            {
                throw new InvalidDataException("The bundle graphics entry list is invalid.");
            }

            foreach (var graphic in graphics)
            {
                yield return RequireReference((graphic as JsonObject)?["file"]);
            }
        }
    }

    private static string RequireReference(JsonNode? node) =>
        String(node) is { Length: > 0 } path
            ? path
            : throw new InvalidDataException("A bundle file reference is invalid.");

    internal static IReadOnlyList<string> ViewPaths(string root) =>
        ViewPaths(ReadProjectJsonBytes(ResolveBundleEntry(root, ManifestFile)));

    internal static IReadOnlyList<string> ViewPaths(byte[] manifest) =>
        Paths((ReadJsonContent<JsonObject>(manifest)["contents"] as JsonObject)?["screens"]);

    private static string ResolveBundleEntry(string root, string path)
    {
        if (
            path.Equals(".editor", StringComparison.OrdinalIgnoreCase)
            || path.StartsWith(".editor/", StringComparison.OrdinalIgnoreCase)
        )
        {
            throw new InvalidDataException("A bundle file reference points to editor metadata.");
        }

        return EditorProjectPaths.Resolve(root, path);
    }

    private static void CreateEmptyBundle(string destination, string name)
    {
        Directory.CreateDirectory(destination);
        File.WriteAllText(
            Path.Combine(destination, ManifestFile),
            ProtocolJson.Serialize(
                new
                {
                    schemaVersion = "0.2",
                    name,
                    createdAt = DateTimeOffset.UtcNow,
                    source = new
                    {
                        tiaVersion = "V21.1",
                        project = (string?)null,
                        hmiDevice = (string?)null,
                        deviceType = (string?)null,
                    },
                    languages = Array.Empty<string>(),
                    registry = (string?)null,
                    contents = new
                    {
                        screens = Array.Empty<string>(),
                        sources = Array.Empty<string>(),
                        faceplates = Array.Empty<object>(),
                        scenarios = Array.Empty<string>(),
                    },
                }
            )
        );
    }

    private sealed record Metadata(
        int Version,
        IReadOnlyList<EditorProjectBaseline> Baseline,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            IReadOnlyList<EditorProjectDraft>? Drafts = null
    );
}

internal sealed class EditorProjectException(string code, string message) : IOException(message)
{
    public string Code { get; } = code;
}
