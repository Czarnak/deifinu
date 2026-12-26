using System.Globalization;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Deifinu.Core.Graphics;
using Deifinu.Rdf;

namespace Deifinu.Core.Vci;

public sealed record VciCompiledGraphicsOptions(
    string InputPath,
    CancellationToken CancellationToken = default
)
{
    internal bool ConfirmUnverified { get; init; }
    internal Func<CancellationToken, Task>? VerifySelectedInput { get; init; }
}

public sealed record VciGraphicsReport(
    int Written,
    int Named,
    int Unnamed,
    int Skipped,
    int Diagnostics,
    bool Truncated = false
)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public VciListsReport? Lists { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Identity { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Freshness { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SavedContentId { get; init; }
}

public sealed record VciListsReport(int TextLists, int GraphicLists, int Diagnostics);

internal sealed record CompiledGraphicsExport(
    GraphicsIndex Index,
    IReadOnlyList<(GraphicsIndexEntry Entry, byte[] Data)> Assets,
    VciGraphicsReport Report
)
{
    internal CompiledGraphicLookup GraphicLookup { get; } = new(Index);
    public GraphicsIndex Index => GraphicLookup.Index;
    public CompiledListIndex? Lists { get; init; }
    internal uint ResourceSystemId { get; init; } = RdfDeviceIdentity.LegacyResourceSystemId;
    public IReadOnlyList<VciDiagnostic> ListDiagnostics { get; init; } = [];
    internal IReadOnlyList<VciDiagnostic> InventoryDiagnostics { get; init; } = [];
    internal IReadOnlyList<VciDiagnostic> RequiredGaps { get; init; } = [];
    internal NativeFaceplateBundlePlan? Faceplates { get; init; }
    public bool OmitGraphicsIndex { get; init; }
    internal Func<CancellationToken, Task>? VerifyInputs { get; init; }

    private static readonly Regex UnsafeName = new(
        "[^a-zA-Z0-9._-]+",
        RegexOptions.CultureInvariant
    );
    private static readonly Regex ReservedName = new(
        @"\A(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    );

    internal static CompiledGraphicsExport Build(
        GraphicsSource source,
        IReadOnlyList<DecodedGraphic> images,
        IReadOnlyDictionary<int, string> names,
        IReadOnlyList<GraphicsIndexDiagnostic> diagnostics,
        int skipped,
        bool truncated
    )
    {
        var usedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var usedKeys = new HashSet<string>(StringComparer.Ordinal);
        var assets = new List<(GraphicsIndexEntry Entry, byte[] Data)>();
        foreach (
            var image in images
                .OrderBy(image => names.ContainsKey(image.Id))
                .ThenBy(image => image.Id)
        )
        {
            var name = names.GetValueOrDefault(image.Id);
            var id = image.Id.ToString(CultureInfo.InvariantCulture);
            var key = GraphicsIndex.Key(image.Id, name);
            if (!usedKeys.Add(key))
            {
                throw new InvalidDataException(
                    $"The compiled graphics share renderer key '{key}'."
                );
            }
            var stem = name is null
                ? $"graphic-{id}"
                : UnsafeName.Replace(name, "-").Trim('.', '-', '_');
            if (string.IsNullOrEmpty(stem) || ReservedName.IsMatch(stem))
            {
                stem = $"graphic-{id}";
            }
            if (stem.Length > 90)
            {
                stem = stem[..90].TrimEnd('.', '-', '_');
            }

            var path = $"graphics/{stem}.{image.Format}";
            for (var suffix = 1; !usedPaths.Add(path); suffix++)
            {
                path =
                    $"graphics/{stem}-{id}-{suffix.ToString(CultureInfo.InvariantCulture)}.{image.Format}";
            }
            assets.Add(
                (
                    new(
                        name,
                        image.Id,
                        path,
                        image.Format,
                        image.Width,
                        image.Height,
                        image.Data.Length,
                        image.Sha256
                    ),
                    image.Data
                )
            );
        }

        assets.Sort((left, right) => left.Entry.Id.CompareTo(right.Entry.Id));
        var entries = assets.Select(asset => asset.Entry).ToArray();
        var named = entries.Count(entry => entry.Name is not null);
        return new(
            new(source, entries, diagnostics),
            assets,
            new(
                entries.Length,
                named,
                entries.Length - named,
                skipped,
                diagnostics.Count,
                truncated
            )
        );
    }

    internal static string InputRoot(string path)
    {
        var fullPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        var directory = new DirectoryInfo(fullPath);
        if (
            directory.Name.Equals("Saved", StringComparison.OrdinalIgnoreCase)
            && directory.Parent?.Parent is { } instances
            && instances.Name.Equals("I", StringComparison.OrdinalIgnoreCase)
            && instances.Parent is { } hmi
            && hmi.Name.Equals("HMI", StringComparison.OrdinalIgnoreCase)
            && hmi.Parent is { } im
            && im.Name.Equals("IM", StringComparison.OrdinalIgnoreCase)
            && im.Parent is { } project
        )
        {
            return project.FullName;
        }
        return fullPath;
    }
}
