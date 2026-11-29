using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Deifinu.Core.Faceplates;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

public sealed record VciScreenDependency(string Path, string Reason);

public sealed record VciSessionScreen(
    string Path,
    string Name,
    IReadOnlyList<VciScreenDependency> Dependencies,
    IReadOnlyList<string> Diagnostics
);

public sealed record VciSelectionReason(string SourcePath, string Reason);

public sealed record VciSelectedScreen(
    string Path,
    string Name,
    bool Explicit,
    IReadOnlyList<VciSelectionReason> Reasons
);

public sealed record VciSessionSelection(IReadOnlyList<VciSelectedScreen> Screens);

public sealed record VciSessionBundle(string DirectoryPath, IReadOnlyList<string> Entries);

/// <summary>Catalog and selection of a file-only Unified VCI workspace.</summary>
public sealed class VciSessionDocument
{
    // Keep the produced JSON within the limits enforced by the web bundle reader.
    private const int MaximumJsonFileBytes = 16 * 1024 * 1024;
    private const int MaximumScreenJsonBytes = 64 * 1024 * 1024;
    private static readonly StringComparer PathComparer = StringComparer.OrdinalIgnoreCase;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { MaxDepth = 256 };
    private static readonly Regex LanguageCode = new(
        @"\A[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );

    private readonly string _workspacePath;
    private readonly VciWorkspace _workspace;
    private readonly Dictionary<string, VciSessionScreen> _catalog;
    private readonly Dictionary<string, VciScreenPackage> _packages;

    private VciSessionDocument(string workspacePath, VciWorkspace workspace)
    {
        _workspacePath = workspacePath;
        _workspace = workspace;
        Screens = VciScreenDependencyResolver.Resolve(workspace.Screens);
        _catalog = Screens.ToDictionary(screen => screen.Path, PathComparer);
        _packages = workspace.Screens.ToDictionary(package => package.Screen.Path, PathComparer);
    }

    public IReadOnlyList<VciSessionScreen> Screens { get; }

    public IReadOnlyList<VciDiagnostic> Diagnostics => _workspace.Diagnostics;

    public static VciSessionDocument Read(string workspacePath)
    {
        var fullPath = Path.GetFullPath(workspacePath);
        return new VciSessionDocument(fullPath, VciWorkspaceReader.Read(fullPath));
    }

    public VciSessionSelection Select(IReadOnlyList<string> selected, IReadOnlyList<string> excluded)
    {
        var explicitPaths = selected.Select(Resolve).Distinct(PathComparer).ToArray();
        var explicitSet = explicitPaths.ToHashSet(PathComparer);
        var excludedSet = excluded.Select(Resolve).ToHashSet(PathComparer);
        var chosen = explicitPaths.ToList();
        var seen = explicitPaths.ToHashSet(PathComparer);
        var reasons = new Dictionary<string, List<VciSelectionReason>>(PathComparer);

        // Append each dependency once, even when several windows reference it or the graph cycles.
        // An explicit choice takes precedence if the same screen was previously excluded.
        for (var index = 0; index < chosen.Count; index++)
        {
            var path = chosen[index];
            foreach (var dependency in _catalog[path].Dependencies)
            {
                if (explicitSet.Contains(dependency.Path) || excludedSet.Contains(dependency.Path))
                {
                    continue;
                }
                if (seen.Add(dependency.Path))
                {
                    chosen.Add(dependency.Path);
                    reasons.Add(dependency.Path, []);
                }
                var reason = new VciSelectionReason(path, dependency.Reason);
                if (!reasons[dependency.Path].Contains(reason))
                {
                    reasons[dependency.Path].Add(reason);
                }
            }
        }

        return new VciSessionSelection(
            chosen.Select(path =>
                new VciSelectedScreen(
                    path,
                    _catalog[path].Name,
                    explicitSet.Contains(path),
                    reasons.TryGetValue(path, out var source) ? source.AsReadOnly() : []
                )
            ).ToArray()
        );
    }

    public VciSessionBundle Write(
        string outputDirectory,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry = null
    )
    {
        var selection = Select(selected, excluded);
        if (selection.Screens.Count == 0)
        {
            throw new ArgumentException("Select at least one screen for the bundle.", nameof(selected));
        }

        var output = Path.TrimEndingDirectorySeparator(Path.GetFullPath(outputDirectory));
        ValidateOutput(output);
        var parent = Path.GetDirectoryName(output)!;
        Directory.CreateDirectory(parent);
        var stage = Directory.CreateDirectory(Path.Combine(parent, $".deifinu-{Guid.NewGuid():N}"));
        try
        {
            var entries = WriteBundle(stage.FullName, selection, registry);
            Directory.Move(stage.FullName, output);
            return new VciSessionBundle(output, entries);
        }
        finally
        {
            // This unique directory was created above beside the requested destination.
            if (Directory.Exists(stage.FullName) && PathComparer.Equals(Path.GetDirectoryName(stage.FullName), parent))
            {
                stage.Delete(recursive: true);
            }
        }
    }

    private IReadOnlyList<string> WriteBundle(
        string stage,
        VciSessionSelection selection,
        FaceplateRegistry? registry
    )
    {
        const string inventoryPath = "reports/inventory.json";
        const string manifestPath = "bundle.json";
        var views = new List<string>();
        var rawPaths = new List<string>();
        var diagnostics = new List<VciDiagnostic>();
        var languages = new SortedSet<string>(StringComparer.Ordinal);
        var devices = new HashSet<string>(PathComparer);
        var selectedPackages = selection.Screens.Select(picked => _packages[picked.Path]).ToArray();
        var resources = VciDeviceResources.Collect(
            _workspace,
            selectedPackages.Select(VciDeviceResources.ScreenDevice).Distinct(PathComparer).ToArray(),
            selectedPackages
        );
        languages.UnionWith(resources.Report.Languages.Where(language => LanguageCode.IsMatch(language)));
        var resourcePaths = resources.Sources.Select(source =>
        {
            var path = "source/" + source.Path;
            using var file = CreateFile(stage, path);
            file.Write(source.Content.Span);
            return path;
        }).ToArray();
        var resourceSet = resources.Sources.Select(source => source.Path).ToHashSet(PathComparer);
        diagnostics.AddRange(Diagnostics.Where(diagnostic => resourceSet.Contains(diagnostic.Path)));
        var faceplates = new FaceplateBundle(stage, registry);
        long screenJsonBytes = 0;
        foreach (var picked in selection.Screens)
        {
            var package = _packages[picked.Path];
            if (package.DevicePath is { } device)
            {
                devices.Add(device);
            }
            ReadLanguages(package.TextLibrary, "TextLibraries", languages);
            ReadLanguages(package.FontLibrary, "FontDescLibraries", languages);
            var packagePaths = new HashSet<string>(PathComparer);
            foreach (var source in Sources(package))
            {
                var path = "source/" + source.Path;
                using var file = CreateFile(stage, path);
                file.Write(source.Content.Span);
                rawPaths.Add(path);
                packagePaths.Add(source.Path);
            }

            var fileDiagnostics = Diagnostics.Where(
                diagnostic => packagePaths.Contains(diagnostic.Path)
            ).ToArray();
            diagnostics.AddRange(fileDiagnostics);
            var view = VciScreenProjector.Project(package);
            var viewPath = $"screens/{(views.Count + 1).ToString("D4", CultureInfo.InvariantCulture)}.json";
            screenJsonBytes += WriteJson(
                stage,
                viewPath,
                view with
                {
                    Root = faceplates.Link(view.Root),
                    Diagnostics = view.Diagnostics
                        .Concat(_catalog[picked.Path].Diagnostics)
                        .Concat(fileDiagnostics.Select(diagnostic => diagnostic.Message))
                        .ToArray(),
                },
                MaximumJsonFileBytes
            );
            if (screenJsonBytes > MaximumScreenJsonBytes)
            {
                throw new IOException("The selected screens exceed the bundle's 64 MiB JSON limit.");
            }
            views.Add(viewPath);
        }

        WriteJson(
            stage,
            inventoryPath,
            new { selection.Screens, Diagnostics = diagnostics, Resources = resources.Report, Faceplates = faceplates.Report },
            MaximumJsonFileBytes
        );
        WriteJson(
            stage,
            manifestPath,
            new
            {
                SchemaVersion = "0.2",
                Name = "Unified VCI session",
                CreatedAt = DateTimeOffset.UtcNow,
                Source = new
                {
                    TiaVersion = "V21.1",
                    Project = (string?)null,
                    HmiDevice = devices.Count == 1 && devices.Single() != "." ? devices.Single().Split('/')[^1] : null,
                    DeviceType = (string?)null,
                },
                Languages = languages,
                Registry = registry?.Name,
                Contents = new
                {
                    Screens = views,
                    Sources = rawPaths,
                    Resources = resourcePaths,
                    Inventory = inventoryPath,
                    Faceplates = faceplates.References,
                    Scenarios = Array.Empty<string>(),
                },
            },
            MaximumJsonFileBytes
        );
        return [manifestPath, .. views, .. rawPaths, .. resourcePaths, .. faceplates.Paths, inventoryPath];
    }

    internal void ValidateOutput(string output)
    {
        var parent = Path.GetDirectoryName(output);
        if (parent is null)
        {
            throw new ArgumentException("Choose a bundle destination outside the VCI workspace.");
        }
        var sourceFolder = ResolveDirectoryLinks(_workspacePath);
        var targetFolder = Path.Combine(ResolveDirectoryLinks(parent), Path.GetFileName(output));
        var relative = Path.GetRelativePath(sourceFolder, targetFolder);
        var outsideWorkspace =
            Path.IsPathRooted(relative)
            || relative == ".."
            || relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal);
        if (!outsideWorkspace)
        {
            throw new ArgumentException("Choose a bundle destination outside the VCI workspace.");
        }
        if (Directory.Exists(output) || File.Exists(output))
        {
            throw new IOException("The bundle destination already exists. Choose a new folder.");
        }
    }

    private static string ResolveDirectoryLinks(string fullPath)
    {
        var root = Path.GetPathRoot(fullPath)!;
        var resolved = root;
        foreach (var segment in fullPath[root.Length..].Split(
            Path.DirectorySeparatorChar,
            StringSplitOptions.RemoveEmptyEntries
        ))
        {
            resolved = Path.Combine(resolved, segment);
            var directory = new DirectoryInfo(resolved);
            if (directory.Exists && directory.ResolveLinkTarget(returnFinalTarget: true) is { } target)
            {
                resolved = ResolveDirectoryLinks(target.FullName);
            }
        }
        return resolved;
    }

    private string Resolve(string selection)
    {
        if (string.IsNullOrWhiteSpace(selection))
        {
            throw new ArgumentException("Choose a screen name or a workspace-relative screen path.");
        }
        if (_catalog.TryGetValue(selection.Replace('\\', '/'), out var byPath))
        {
            return byPath.Path;
        }
        var names = Screens.Where(screen => PathComparer.Equals(screen.Name, selection)).Take(2).ToArray();
        return names.Length switch
        {
            1 => names[0].Path,
            0 => throw new ArgumentException("A selected screen was not found in the workspace."),
            _ => throw new ArgumentException("A selected screen name is ambiguous. Use its workspace-relative path."),
        };
    }

    private static IEnumerable<VciSource> Sources(VciScreenPackage package) =>
        new[] { package.Screen, package.TextLibrary, package.FontLibrary, package.EventModule, package.TriggerModule }
            .OfType<VciSource>();

    private static void ReadLanguages(VciSource? source, string root, SortedSet<string> languages)
    {
        if (VciSourceReader.Mapping(source?.Document, root) is not { } libraries)
        {
            return;
        }
        foreach (var library in libraries.Children.Values.OfType<YamlMappingNode>())
        {
            if (VciSourceReader.Property(library, "Languages") is YamlSequenceNode values)
            {
                foreach (var scalar in values.Children.OfType<YamlScalarNode>())
                {
                    if (scalar.Value is { } code && LanguageCode.IsMatch(code))
                    {
                        languages.Add(code);
                    }
                }
            }
        }
    }

    private static FileStream CreateFile(string folder, string relativePath)
    {
        var segments = relativePath.Split('/');
        if (segments.Any(segment =>
            segment.Length == 0
            || segment is "." or ".."
            || segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
        ))
        {
            throw new IOException("A source file name cannot be represented in the portable bundle.");
        }
        var full = Path.Combine(folder, Path.Combine(segments));
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        return new FileStream(full, FileMode.CreateNew, FileAccess.Write, FileShare.None);
    }

    private static long WriteJson<T>(string folder, string path, T content, int? maximumBytes = null)
    {
        using var file = CreateFile(folder, path);
        JsonSerializer.Serialize(file, content, Json);
        if (maximumBytes is { } limit && file.Length > limit)
        {
            throw new IOException("A bundle JSON file exceeds the 16 MiB limit.");
        }
        return file.Length;
    }

    private sealed record FaceplateReference(
        string Type,
        string Version,
        string ContainedType,
        string ContentHash,
        string? VersionGuid,
        string Path,
        IReadOnlyList<string> Files
    );

    private sealed record FaceplateReport(int Resolved, int Missing, int Conflicts, int Types, int MissingGraphics);

    private sealed class FaceplateBundle(string stage, FaceplateRegistry? registry)
    {
        private readonly Dictionary<string, VciFaceplateLink> _links = new(StringComparer.Ordinal);
        private readonly List<FaceplateReference> _references = [];
        private int _resolved;
        private int _missing;
        private int _conflicts;
        private int _missingGraphics;

        public IReadOnlyList<FaceplateReference> References => _references;

        public IEnumerable<string> Paths =>
            _references.SelectMany(reference => reference.Files.Prepend(reference.Path));

        public FaceplateReport Report => new(_resolved, _missing, _conflicts, _references.Count, _missingGraphics);

        public VciScreenNode Link(VciScreenNode node)
        {
            var link = node.FaceplateType is { } token ? Resolve(token) : null;
            switch (link?.Status)
            {
                case "resolved": _resolved++; break;
                case "conflict": _conflicts++; break;
                case "missing": _missing++; break;
            }
            return node with
            {
                Faceplate = link,
                Children = node.Children.Count == 0 ? node.Children : node.Children.Select(Link).ToArray(),
            };
        }

        private VciFaceplateLink Resolve(string token)
        {
            if (_links.TryGetValue(token, out var existing))
            {
                return existing;
            }

            var resolution = registry?.Resolve(token);
            var link = resolution?.Entry is { } entry
                ? Embed(entry)
                : new VciFaceplateLink(
                    resolution?.Status == FaceplateResolutionStatus.Conflict ? "conflict" : "missing",
                    null,
                    null
                );
            _links.Add(token, link);
            return link;
        }

        private VciFaceplateLink Embed(FaceplateEntry entry)
        {
            var index = (_references.Count + 1).ToString("D4", CultureInfo.InvariantCulture);
            var folder = $"faceplates/{index}/{entry.ContentHash}";
            var definition = $"{folder}/definition.json";
            var assets = new List<string>();
            foreach (var source in entry.Files)
            {
                var isDefinition = source.RelativePath == "definition.json";
                if (!isDefinition && !source.RelativePath.StartsWith("graphics/", StringComparison.Ordinal))
                {
                    continue;
                }
                if (isDefinition && source.Content.Length > MaximumJsonFileBytes)
                {
                    throw new IOException("A faceplate definition exceeds the 16 MiB JSON limit.");
                }
                var path = $"{folder}/{source.RelativePath}";
                using var file = CreateFile(stage, path);
                file.Write(source.Content.Span);
                if (!isDefinition)
                {
                    assets.Add(path);
                }
            }
            if (!File.Exists(Path.Combine(stage, definition)))
            {
                throw new IOException("A selected registry entry is missing its faceplate definition.");
            }
            _references.Add(
                new FaceplateReference(
                    entry.Type, entry.Version, entry.ContainedType, entry.ContentHash,
                    entry.VersionGuid?.ToString(), definition, assets
                )
            );
            _missingGraphics += entry.MissingGraphics.Count;
            return new VciFaceplateLink("resolved", definition, entry.ContentHash);
        }
    }
}
