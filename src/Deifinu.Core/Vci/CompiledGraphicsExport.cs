using System.Globalization;
using System.Text.RegularExpressions;
using System.Xml;
using Deifinu.Core.Graphics;

namespace Deifinu.Core.Vci;

public sealed record VciCompiledGraphicsOptions(
    string InputPath,
    Rdf2XmlDecoder? Decoder = null,
    CancellationToken CancellationToken = default
);

public sealed record VciGraphicsReport(int Written, int Named, int Unnamed, int Skipped, int Diagnostics, bool Truncated = false);

internal sealed record CompiledGraphicsExport(
    GraphicsIndex Index,
    IReadOnlyList<(GraphicsIndexEntry Entry, byte[] Data)> Assets,
    VciGraphicsReport Report
)
{
    private static readonly Regex UnsafeName = new("[^a-zA-Z0-9._-]+", RegexOptions.CultureInvariant);
    private static readonly Regex ReservedName = new(
        @"\A(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    );

    public static async Task<CompiledGraphicsExport> ReadAsync(
        VciCompiledGraphicsOptions options,
        IReadOnlyList<VciScreenPackage> screens,
        IEnumerable<string> screenNames,
        DateTimeOffset exportedAt,
        CancellationToken cancellationToken
    )
    {
        var decoder = options.Decoder ?? new Rdf2XmlDecoder();
        CompiledHmiDevice device;
        try
        {
            device = await new CompiledHmiLocator(decoder).LocateAsync(options.InputPath, screenNames, cancellationToken).ConfigureAwait(false);
        }
        catch (XmlException exception)
        {
            throw new InvalidDataException("The compiled HMI catalog is unreadable. Check the selected project or Saved folder.", exception);
        }
        var diagnostics = new List<GraphicsDiagnostic>();
        if (device.CompiledAt is { } compiledAt && compiledAt < exportedAt)
        {
            diagnostics.Add(new("stale-compiled", "The compiled graphics are older than the VCI screen export."));
        }

        var files = ImageLibraryFiles.Discover(device.SavedDirectory);
        IReadOnlyList<DecodedGraphic> images = [];
        var skipped = 0;
        var truncated = false;
        if (files.NeutralPath is { } neutral)
        {
            try
            {
                using var xml = await decoder.DecodeAsync(neutral, cancellationToken).ConfigureAwait(false);
                using var stream = xml.OpenRead();
                var library = ImageLibraryDecoder.Decode(stream, cancellationToken);
                images = library.Graphics;
                skipped = library.SkippedCount;
                truncated = library.Truncated;
                diagnostics.AddRange(library.Diagnostics);
            }
            catch (Exception exception) when (IsReadFailure(exception))
            {
                diagnostics.Add(new("unreadable", "The compiled neutral image library could not be decoded."));
            }
        }
        else
        {
            diagnostics.Add(new("no-image-library", "The compiled device has no neutral image library."));
        }

        foreach (var language in files.LanguagePaths)
        {
            try
            {
                using var xml = await decoder.DecodeAsync(language, cancellationToken).ConfigureAwait(false);
                using var stream = xml.OpenRead();
                if (ImageLibraryDecoder.InspectLanguageLibrary(Path.GetFileName(language), stream, cancellationToken) is { } ignored)
                {
                    diagnostics.Add(ignored);
                }
            }
            catch (Exception exception) when (IsReadFailure(exception))
            {
                diagnostics.Add(new("unreadable-language-library", $"Could not inspect {Path.GetFileName(language)}."));
            }
        }

        var declaredIds = images.Select(image => image.Id)
            .Concat(diagnostics.Select(diagnostic => diagnostic.Id).OfType<int>())
            .ToHashSet();
        var joined = await new GraphicNameJoin(decoder).JoinAsync(device, screens, declaredIds, cancellationToken).ConfigureAwait(false);
        diagnostics.AddRange(joined.Diagnostics);
        var indexDiagnostics = diagnostics.Select(issue => new GraphicsIndexDiagnostic(
            issue.Code, issue.Message, issue.Id,
            issue.GraphicName ?? (issue.Id is { } id ? joined.Names.GetValueOrDefault(id) : null)
        )).ToArray();
        return Build(new("compiled", device.Device, device.CompiledAt, $"RDF2XML {decoder.Version}"), images, joined.Names, indexDiagnostics, skipped, truncated);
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
        var assets = new List<(GraphicsIndexEntry Entry, byte[] Data)>();
        foreach (var image in images.OrderBy(image => names.ContainsKey(image.Id)).ThenBy(image => image.Id))
        {
            var name = names.GetValueOrDefault(image.Id);
            var id = image.Id.ToString(CultureInfo.InvariantCulture);
            var stem = name is null ? $"graphic-{id}" : UnsafeName.Replace(name, "-").Trim('.', '-', '_');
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
                path = $"graphics/{stem}-{id}-{suffix.ToString(CultureInfo.InvariantCulture)}.{image.Format}";
            }
            assets.Add((new(name, image.Id, path, image.Format, image.Width, image.Height, image.Data.Length, image.Sha256), image.Data));
        }

        assets.Sort((left, right) => left.Entry.Id.CompareTo(right.Entry.Id));
        var entries = assets.Select(asset => asset.Entry).ToArray();
        var named = entries.Count(entry => entry.Name is not null);
        return new(new(source, entries, diagnostics), assets, new(entries.Length, named, entries.Length - named, skipped, diagnostics.Count, truncated));
    }

    internal static string InputRoot(string path)
    {
        var fullPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        var directory = new DirectoryInfo(fullPath);
        if (directory.Name.Equals("Saved", StringComparison.OrdinalIgnoreCase)
            && directory.Parent?.Parent is { } instances && instances.Name.Equals("I", StringComparison.OrdinalIgnoreCase)
            && instances.Parent is { } hmi && hmi.Name.Equals("HMI", StringComparison.OrdinalIgnoreCase)
            && hmi.Parent is { } im && im.Name.Equals("IM", StringComparison.OrdinalIgnoreCase)
            && im.Parent is { } project)
        {
            return project.FullName;
        }
        return fullPath;
    }

    private static bool IsReadFailure(Exception exception) =>
        exception is IOException or InvalidDataException or XmlException or TimeoutException or UnauthorizedAccessException;
}
