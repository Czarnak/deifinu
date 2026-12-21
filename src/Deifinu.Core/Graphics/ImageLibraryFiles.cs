using System.Globalization;

namespace Deifinu.Core.Graphics;

public sealed record ImageLibraryFiles(string? NeutralPath, IReadOnlyList<string> LanguagePaths)
{
    private const string Prefix = "imageLibrary_";
    private const string Extension = ".rdf";
    private const int NeutralLocale = 127;

    public static ImageLibraryFiles Discover(string savedDirectory) =>
        Discover(savedDirectory, inspectEmptyFiles: false);

    internal static ImageLibraryFiles Discover(string savedDirectory, bool inspectEmptyFiles)
    {
        var directory = Path.Combine(savedDirectory, "graphics");
        if (!Directory.Exists(directory))
            return new(null, []);

        string? neutralPath = null;
        var languagePaths = new List<string>();
        var candidates = Directory
            .EnumerateFiles(directory)
            .Where(path =>
                Path.GetFileName(path).StartsWith(Prefix, StringComparison.OrdinalIgnoreCase)
                && Path.GetExtension(path).Equals(Extension, StringComparison.OrdinalIgnoreCase)
            );
        if (inspectEmptyFiles)
        {
            const int maximumLibraries = 256;
            var bounded = candidates.Take(maximumLibraries + 1).ToArray();
            if (bounded.Length > maximumLibraries)
                throw new InvalidDataException(
                    "The selected compile has too many image libraries."
                );
            candidates = bounded;
        }
        foreach (var path in candidates.Order(StringComparer.Ordinal))
        {
            var name = Path.GetFileName(path);
            if (string.Equals(name, "imageLibrary_127.rdf", StringComparison.OrdinalIgnoreCase))
            {
                if (neutralPath is not null)
                    throw new InvalidDataException("Multiple neutral image libraries were found.");
                neutralPath = path;
                continue;
            }

            if (
                name.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase)
                && name.EndsWith(Extension, StringComparison.OrdinalIgnoreCase)
                && name.Length > Prefix.Length + Extension.Length
                && int.TryParse(
                    name.AsSpan(Prefix.Length, name.Length - Prefix.Length - Extension.Length),
                    NumberStyles.None,
                    CultureInfo.InvariantCulture,
                    out var locale
                )
                && locale > 0
                && locale != NeutralLocale
                && (inspectEmptyFiles || new FileInfo(path).Length != 0)
            )
                languagePaths.Add(path);
        }

        return new(neutralPath, languagePaths);
    }
}
