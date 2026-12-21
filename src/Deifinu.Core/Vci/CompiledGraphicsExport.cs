using System.Globalization;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Xml;
using Deifinu.Core.Graphics;

namespace Deifinu.Core.Vci;

public sealed record VciCompiledGraphicsOptions(
    string InputPath,
    Rdf2XmlDecoder? Decoder = null,
    CancellationToken CancellationToken = default
)
{
    internal (VciSessionDocument Workspace, CompiledHmiDevice Device)? LiveSelection { get; init; }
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
    public CompiledListIndex? Lists { get; init; }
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

    public static async Task<CompiledGraphicsExport> ReadAsync(
        VciCompiledGraphicsOptions options,
        IReadOnlyList<VciScreenPackage> screens,
        IEnumerable<string> screenNames,
        DateTimeOffset? exportedAt,
        CompiledHmiDevice? explicitLiveDevice,
        CancellationToken cancellationToken
    )
    {
        var decoder = options.Decoder ?? new Rdf2XmlDecoder();
        CompiledHmiDevice device;
        try
        {
            device = explicitLiveDevice
                ?? await new CompiledHmiLocator(decoder)
                    .LocateAsync(options.InputPath, screenNames, cancellationToken)
                    .ConfigureAwait(false);
        }
        catch (XmlException exception)
        {
            throw new InvalidDataException(
                "The compiled HMI catalog is unreadable. Check the selected project or Saved folder.",
                exception
            );
        }
        var diagnostics = new List<GraphicsDiagnostic>();
        var stale =
            device.CompiledAt is { } compiledAt
            && exportedAt is { } exported
            && compiledAt < exported;
        if (stale)
        {
            diagnostics.Add(
                new("stale-compiled", "The compiled graphics are older than the VCI screen export.")
            );
        }
        if (device.HasUnsavedCompile)
        {
            diagnostics.Add(
                new(
                    "unsaved-compile",
                    $"{device.Device} also has a compile that is not saved (its Context folder). Deifinu reads only the saved compile; save the project in TIA Portal to include a newer one."
                )
            );
        }

        var files = ImageLibraryFiles.Discover(device.SavedDirectory);
        IReadOnlyList<DecodedGraphic> images = [];
        var skipped = 0;
        var truncated = false;
        if (files.NeutralPath is { } neutral)
        {
            try
            {
                using var xml = await decoder
                    .DecodeAsync(neutral, cancellationToken)
                    .ConfigureAwait(false);
                using var stream = xml.OpenRead();
                var library = ImageLibraryDecoder.Decode(stream, cancellationToken);
                images = library.Graphics;
                skipped = library.SkippedCount;
                truncated = library.Truncated;
                diagnostics.AddRange(library.Diagnostics);
            }
            catch (Exception exception) when (IsReadFailure(exception))
            {
                diagnostics.Add(
                    new("unreadable", "The compiled neutral image library could not be decoded.")
                );
            }
        }
        else
        {
            diagnostics.Add(
                new("no-image-library", "The compiled device has no neutral image library.")
            );
        }

        foreach (var language in files.LanguagePaths)
        {
            try
            {
                using var xml = await decoder
                    .DecodeAsync(language, cancellationToken)
                    .ConfigureAwait(false);
                using var stream = xml.OpenRead();
                if (
                    ImageLibraryDecoder.InspectLanguageLibrary(
                        Path.GetFileName(language),
                        stream,
                        cancellationToken
                    ) is
                    { } ignored
                )
                {
                    diagnostics.Add(ignored);
                }
            }
            catch (Exception exception) when (IsReadFailure(exception))
            {
                diagnostics.Add(
                    new(
                        "unreadable-language-library",
                        $"Could not inspect {Path.GetFileName(language)}."
                    )
                );
            }
        }

        var declaredIds = images
            .Select(image => image.Id)
            .Concat(diagnostics.Select(diagnostic => diagnostic.Id).OfType<int>())
            .ToHashSet();
        var joined = await new GraphicNameJoin(decoder)
            .JoinAsync(device, screens, declaredIds, cancellationToken)
            .ConfigureAwait(false);
        diagnostics.AddRange(joined.Diagnostics);
        var indexDiagnostics = diagnostics
            .Select(issue => new GraphicsIndexDiagnostic(
                issue.Code,
                issue.Message,
                issue.Id,
                issue.GraphicName
                    ?? (issue.Id is { } id ? joined.Names.GetValueOrDefault(id) : null)
            ))
            .ToArray();
        var export = Build(
            new("compiled", device.Device, device.CompiledAt, $"RDF2XML {decoder.Version}"),
            images,
            joined.Names,
            indexDiagnostics,
            skipped,
            truncated
        );
        var lists = await new CompiledListLibraryReader(decoder)
            .ReadAsync(
                device,
                joined.Names,
                images.Select(image => image.Id).ToHashSet(),
                cancellationToken
            )
            .ConfigureAwait(false);
        var listDiagnostics = lists.Diagnostics.ToList();
        if (
            lists.Index is null
            && listDiagnostics.Count == 0
            && VciDeviceResources.HasListReferences(screens)
        )
        {
            listDiagnostics.Add(
                new(
                    "resource-list-library-missing",
                    ResourceListsIndex.RelativePath,
                    "The compiled device has no readable list entries for its VCI list references."
                )
            );
        }
        if (lists.Index is not null && stale)
        {
            listDiagnostics.Add(
                new(
                    "stale-compiled-lists",
                    ResourceListsIndex.RelativePath,
                    "The compiled resource lists are older than the VCI screen export."
                )
            );
        }
        return export with
        {
            Lists = lists.Index,
            ListDiagnostics = listDiagnostics,
            OmitGraphicsIndex = files.NeutralPath is null,
            Report = export.Report with
            {
                Lists =
                    lists.Index is not null || listDiagnostics.Count > 0
                        ? new(
                            lists.Index?.TextLists.Count ?? 0,
                            lists.Index?.GraphicLists.Count ?? 0,
                            listDiagnostics.Count
                        )
                        : null,
            },
        };
    }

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
            var key = GraphicKey(image.Id, name);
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

    internal static string GraphicKey(int id, string? name) =>
        name ?? FormattableString.Invariant($"graphic-{id}");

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

    private static bool IsReadFailure(Exception exception) =>
        exception
            is IOException
                or InvalidDataException
                or XmlException
                or TimeoutException
                or UnauthorizedAccessException;
}
