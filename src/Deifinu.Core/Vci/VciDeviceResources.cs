using System.Text.RegularExpressions;
using Deifinu.Core.Graphics;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

internal sealed record VciResourceCategory(
    string Kind,
    string Status,
    int? Count,
    IReadOnlyList<string> Files,
    string? Detail
);

internal sealed record VciResourceReference(
    string Kind,
    string Status,
    string Reference,
    int Count
);

internal sealed record VciDeviceResourceReport(
    string Scope,
    IReadOnlyList<string> Languages,
    IReadOnlyList<VciResourceCategory> Categories,
    IReadOnlyList<VciResourceReference> ReferenceIssues
);

internal sealed record VciDeviceResources(
    IReadOnlyList<VciSource> Sources,
    VciDeviceResourceReport Report
)
{
    private static readonly StringComparer PathComparer = StringComparer.OrdinalIgnoreCase;
    private const string GraphicPrefix = "GraphicCollection.";
    private static readonly string[] TagGroups = ["SimpleTags", "StructureTags", "ArrayTags"];
    private static readonly Regex ArrayIndex = new(
        @"\[([0-9]+)\]",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );

    public static string? ScreenDevice(VciScreenPackage screen) =>
        screen
            .Screen.Path.Split('/')
            .SkipLast(1)
            .Count(part => part.Equals("Screens", StringComparison.OrdinalIgnoreCase)) > 1
            ? null
            : screen.DevicePath;

    public static bool HasListReferences(IEnumerable<VciScreenPackage> screens) =>
        screens.Any(screen =>
            screen.Screen.Document is { } document
            && Properties(document)
                .Any(property =>
                    property.Key == "ResourceList"
                    && property.Node is YamlScalarNode { Value.Length: > 0 }
                )
        );

    public static VciDeviceResources Collect(
        VciWorkspace workspace,
        IReadOnlyCollection<string?> selectedDevicePaths,
        IReadOnlyCollection<VciScreenPackage> selectedScreens,
        CompiledListIndex? lists,
        GraphicsIndex? graphics
    )
    {
        var selected = selectedDevicePaths.OfType<string>().ToHashSet(PathComparer);
        var devicePaths = workspace.DevicePaths.OrderByDescending(path => path.Length).ToArray();
        var indexed = workspace.Sources.ToDictionary(source => source.Path, PathComparer);
        var byDevice = new Dictionary<string, HashSet<string>>(PathComparer);
        var included = new Dictionary<string, VciSource>(PathComparer);
        var categories = new List<VciResourceCategory>();

        string? Device(string path) =>
            devicePaths.FirstOrDefault(device =>
                device == "." || path.StartsWith(device + "/", StringComparison.OrdinalIgnoreCase)
            );
        bool InSelectedDevice(VciSource source) =>
            Device(source.Path) is { } device && selected.Contains(device);

        var tagTables = workspace.TagTables.Where(InSelectedDevice).ToArray();
        var tagTableCount = 0;
        foreach (var file in tagTables)
        {
            if (VciSourceReader.Mapping(file.Document, "TagTables") is not { } tables)
            {
                continue;
            }
            var device = Device(file.Path)!;
            if (!byDevice.TryGetValue(device, out var names))
            {
                byDevice.Add(device, names = new HashSet<string>(StringComparer.OrdinalIgnoreCase));
            }
            tagTableCount += tables.Children.Count;
            foreach (var table in tables.Children.Values.OfType<YamlMappingNode>())
            {
                foreach (var group in TagGroups)
                {
                    if (VciSourceReader.Mapping(table, group) is { } members)
                    {
                        CollectTagNames(members, "", names);
                    }
                }
            }
        }
        Add("HMI tag tables", tagTableCount, tagTables);

        var typeFiles = workspace
            .Sources.Where(source =>
                InSelectedDevice(source)
                && VciSourceReader.Mapping(source.Document, "StructureTagTypes") is not null
            )
            .ToArray();
        var typeSources = new List<VciSource>(typeFiles);
        var missingTypeCompanions = 0;
        var scopedIntegrity = workspace
            .Sources.Where(source =>
                InSelectedDevice(source)
                && source.Path.EndsWith(".libint", StringComparison.OrdinalIgnoreCase)
            )
            .ToArray();
        foreach (var file in typeFiles)
        {
            var directory = file.Path[..(file.Path.LastIndexOf('/') + 1)];
            var name = file.Path[directory.Length..];
            var integrity = scopedIntegrity
                .Where(source =>
                    source.Path.StartsWith(directory, StringComparison.OrdinalIgnoreCase)
                    && !source.Path.AsSpan(directory.Length).Contains('/')
                    && VciSourceReader.Property(source.Document, "DocumentHash")
                        is YamlSequenceNode hash
                    && hash.Children.OfType<YamlMappingNode>()
                        .Any(item =>
                            VciSourceReader.Property(item, "FileName")
                                is YamlScalarNode { Value: { } filename }
                            && PathComparer.Equals(filename, name)
                        )
                )
                .Take(2)
                .ToArray();
            if (integrity.Length != 1)
            {
                missingTypeCompanions++;
                continue;
            }
            var match = integrity[0];
            typeSources.Add(match);
            if (indexed.TryGetValue(match.Path[..^".libint".Length] + ".libinfo", out var metadata))
            {
                typeSources.Add(metadata);
            }
            else
            {
                missingTypeCompanions++;
            }
        }
        Add(
            "HMI user data types",
            typeFiles.Sum(file =>
                VciSourceReader.Mapping(file.Document, "StructureTagTypes")!.Children.Count
            ),
            typeSources,
            missingTypeCompanions > 0
                ? "Some definitions lack an unambiguous exported library companion set."
                : null
        );

        Add("Connections", 0, []);
        AddLists("Text lists", lists?.TextLists.Count);
        AddLists("Graphic lists", lists?.GraphicLists.Count);
        if (graphics is { Graphics.Count: > 0 })
        {
            categories.Add(
                new(
                    "Project graphics",
                    "included",
                    graphics.Graphics.Count,
                    [GraphicsIndex.RelativePath],
                    null
                )
            );
        }
        else
        {
            Add("Project graphics", 0, []);
        }
        var scripts = workspace
            .GlobalScripts.Where(package => InSelectedDevice(package.Metadata))
            .ToArray();
        Add(
            "Global scripts",
            scripts.Length,
            scripts.SelectMany(package =>
                new[] { package.Metadata, package.Module }.OfType<VciSource>()
            ),
            scripts.Any(package => package.Module is null)
                ? "Some script modules lack their JavaScript companion."
                : null
        );

        var languages = new SortedSet<string>(lists?.Languages ?? [], StringComparer.Ordinal);
        var graphicNames = graphics
            ?.Graphics.Select(entry => CompiledGraphicsExport.GraphicKey(entry.Id, entry.Name))
            .ToHashSet(StringComparer.Ordinal);
        var listLookup = new CompiledListLookup(lists);
        var references = new Dictionary<(string Kind, string Status, string Reference), int>();
        foreach (var screen in selectedScreens)
        {
            foreach (var file in new[] { screen.TextLibrary, screen.FontLibrary })
            {
                if (file?.Document is { } companion)
                {
                    foreach (var (key, node) in Properties(companion))
                    {
                        if (key == "Languages" && node is YamlSequenceNode sequence)
                        {
                            languages.UnionWith(
                                sequence
                                    .Children.OfType<YamlScalarNode>()
                                    .Select(value => value.Value)
                                    .OfType<string>()
                                    .Where(value => value.Length > 0)
                            );
                        }
                    }
                }
            }
            if (screen.Screen.Document is not { } document)
            {
                continue;
            }
            byDevice.TryGetValue(ScreenDevice(screen) ?? "", out var names);
            foreach (var (key, node) in Properties(document))
            {
                if (node is not YamlScalarNode { Value: { } value })
                {
                    continue;
                }
                if (key == "Tag")
                {
                    if (value.Length == 0)
                        Note("HMI tag", "empty", "");
                    else if (value.StartsWith('@'))
                        Note("HMI tag", "builtIn", value);
                    else if (names?.Contains(ArrayIndex.Replace(value, ".$1")) != true)
                        Note("HMI tag", names is null ? "unavailable" : "unresolved", value);
                }
                else if (
                    value.StartsWith(GraphicPrefix, StringComparison.Ordinal)
                    && graphicNames?.Contains(value[GraphicPrefix.Length..]) != true
                )
                {
                    Note(
                        "Project graphic",
                        graphicNames is null ? "unavailable" : "unresolved",
                        value
                    );
                }
                else if (
                    key == "ResourceList"
                    && value.Length > 0
                    && listLookup.Find(CompiledListKind.Text, value) is null
                    && listLookup.Find(CompiledListKind.Graphic, value) is null
                )
                {
                    Note("Resource list", lists is null ? "unavailable" : "unresolved", value);
                }
            }
        }

        var scope =
            selected.Count == 0 ? "unknown"
            : selectedDevicePaths.Any(path => path is null)
            || categories.Any(category => category.Status != "included")
                ? "partial"
            : "wholeDevice";
        return new VciDeviceResources(
            included.Values.OrderBy(file => file.Path, StringComparer.Ordinal).ToArray(),
            new VciDeviceResourceReport(
                scope,
                languages.ToArray(),
                categories,
                references
                    .OrderBy(pair => pair.Key.Kind, StringComparer.Ordinal)
                    .ThenBy(pair => pair.Key.Status, StringComparer.Ordinal)
                    .ThenBy(pair => pair.Key.Reference, StringComparer.Ordinal)
                    .Select(pair => new VciResourceReference(
                        pair.Key.Kind,
                        pair.Key.Status,
                        pair.Key.Reference,
                        pair.Value
                    ))
                    .ToArray()
            )
        );

        void Add(string category, int count, IEnumerable<VciSource> sources, string? detail = null)
        {
            var files = sources.DistinctBy(file => file.Path, PathComparer).ToArray();
            foreach (var file in files)
            {
                included.TryAdd(file.Path, file);
            }
            categories.Add(
                new VciResourceCategory(
                    category,
                    files.Length == 0 ? "unavailable"
                        : detail is null ? "included"
                        : "partial",
                    files.Length == 0 ? null : count,
                    files.Select(source => source.Path).ToArray(),
                    files.Length == 0
                        ? "No supported source for this category in the selected device export."
                        : detail
                )
            );
        }

        void AddLists(string category, int? count)
        {
            if (count is > 0)
            {
                categories.Add(
                    new(category, "included", count, [ResourceListsIndex.RelativePath], null)
                );
            }
            else
            {
                Add(category, 0, []);
            }
        }

        void Note(string kind, string status, string reference)
        {
            var key = (kind, status, reference);
            references[key] = references.GetValueOrDefault(key) + 1;
        }
    }

    private static void CollectTagNames(YamlMappingNode group, string prefix, HashSet<string> names)
    {
        foreach (var (key, node) in group.Children)
        {
            if (
                key is not YamlScalarNode { Value: { Length: > 0 } segment }
                || node is not YamlMappingNode item
            )
            {
                continue;
            }
            if (prefix.Length > 0 && !segment.StartsWith('.'))
            {
                continue;
            }
            var path = prefix + segment;
            names.Add(path);
            CollectTagNames(item, path, names);
        }
    }

    private static IEnumerable<(string Key, YamlNode Node)> Properties(YamlNode node)
    {
        if (node is YamlMappingNode mapping)
        {
            foreach (var (key, value) in mapping.Children)
            {
                if (key is YamlScalarNode { Value: { } name })
                {
                    yield return (name, value);
                }
                foreach (var property in Properties(value))
                {
                    yield return property;
                }
            }
        }
        else if (node is YamlSequenceNode sequence)
        {
            foreach (var property in sequence.Children.SelectMany(Properties))
            {
                yield return property;
            }
        }
    }
}
