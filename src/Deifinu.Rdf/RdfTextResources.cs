using System.Globalization;

namespace Deifinu.Rdf;

internal sealed class RdfTextResources
{
    internal const string SearchPattern = "textLibrary_*.rdf";
    private const string Prefix = "textLibrary_";
    internal const uint RecordMetadata = 0x00086b03;
    private readonly Dictionary<(int Collection, int Element), Dictionary<int, string>> text = [];
    private readonly HashSet<(int Collection, int Element)> invalid = [];
    private readonly HashSet<int> invalidCollections = [];
    private readonly Dictionary<int, string?> cultureNames = [];

    internal static async Task<RdfTextResources> ReadAsync(
        string directory,
        IReadOnlySet<int> collections,
        RdfReadBudget budget
    )
    {
        var resources = new RdfTextResources();
        if (collections.Count == 0 || !Directory.Exists(directory))
        {
            return resources;
        }

        var pages = new HashSet<(int Collection, int Locale)>();
        foreach (
            var path in Directory
                .EnumerateFiles(directory, SearchPattern)
                .Order(StringComparer.Ordinal)
        )
        {
            budget.Check();
            if (
                !TryReadPageIds(path, out var collection, out var locale)
                || !collections.Contains(collection)
            )
            {
                continue;
            }

            if (!pages.Add((collection, locale)))
            {
                resources.invalidCollections.Add(collection);
                continue;
            }

            var bytes = await budget.ReadFileAsync(path).ConfigureAwait(false);
            try
            {
                var file = RdfCatalogFile.Parse(bytes, budget);
                resources.AddPage(file, collection, locale);
            }
            catch (InvalidDataException)
            {
                resources.invalidCollections.Add(collection);
            }
        }

        return resources;
    }

    internal bool TryGetTranslations(
        int collection,
        int element,
        out IReadOnlyDictionary<string, string>? translations,
        out string? issue,
        bool requireEveryLocale = false
    )
    {
        translations = null;
        if (invalidCollections.Contains(collection))
        {
            issue = "list-text-page-invalid";
            return false;
        }
        var key = (collection, element);
        if (invalid.Contains(key))
        {
            issue = "list-text-entry-invalid";
            return false;
        }
        if (!text.TryGetValue(key, out var localized))
        {
            issue = "list-text-missing";
            return false;
        }

        var cultureText = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (locale, value) in localized)
        {
            if (cultureNames[locale] is not { } culture)
            {
                continue;
            }
            if (!cultureText.TryAdd(culture, value))
            {
                issue = "list-text-locale-duplicate";
                return false;
            }
        }
        if (requireEveryLocale && cultureText.Count != localized.Count)
        {
            issue = "list-text-locale-unsupported";
            return false;
        }
        translations = cultureText;
        issue = cultureText.Count == 0 ? "list-text-locale-unsupported" : null;
        return cultureText.Count != 0;
    }

    internal static bool TryReadPageIds(string path, out int collection, out int locale)
    {
        collection = 0;
        locale = 0;
        var stem = Path.GetFileNameWithoutExtension(path);
        if (!stem.StartsWith(Prefix, StringComparison.Ordinal))
        {
            return false;
        }
        var ids = stem.AsSpan(Prefix.Length);
        var separator = ids.IndexOf('_');
        return separator > 0
            && int.TryParse(
                ids[..separator],
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out collection
            )
            && int.TryParse(
                ids[(separator + 1)..],
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out locale
            );
    }

    private void AddPage(RdfCatalogFile file, int collection, int locale)
    {
        var library = file.RequireRoot(512);
        if (
            file.Roots.Count != 1
            || library.Key.InstanceId != (uint)collection
            || library.Children.Count != 1
        )
        {
            throw new InvalidDataException("The RDF text page does not match its collection.");
        }
        var child = library.Children.Values.Single();
        if (child.Key.CatalogId is not (513 or 520) || child.Key.InstanceId != (uint)locale)
        {
            throw new InvalidDataException("The RDF text page does not match its language.");
        }

        if (!cultureNames.ContainsKey(locale))
        {
            cultureNames.Add(locale, CultureName(locale));
        }
        var page = child.PayloadReader();
        if (page.ReadUInt32() != RecordMetadata)
        {
            throw new InvalidDataException("The RDF text page uses unsupported metadata.");
        }
        var count = page.ReadCount(RdfReadBudget.MaxTableEntries, minimumRecordSize: 7);
        for (var index = 0; index < count; index++)
        {
            var row = page.ReadFrame();
            var id = RdfListLibrary.ReadId(row.ReadUInt32());
            try
            {
                var value = row.ReadString();
                if (row.ReadByte() != 1)
                {
                    throw new InvalidDataException("The RDF text entry uses unsupported metadata.");
                }
                row.RequireEnd();
                var key = (collection, id);
                if (!text.TryGetValue(key, out var localized))
                {
                    text.Add(key, localized = []);
                }
                if (!localized.TryAdd(locale, value))
                {
                    invalid.Add(key);
                }
            }
            catch (InvalidDataException)
            {
                invalid.Add((collection, id));
            }
        }
        page.RequireEnd();
    }

    private static string? CultureName(int locale)
    {
        try
        {
            var name = CultureInfo.GetCultureInfo(locale).Name;
            return name.Length == 0 ? null : name;
        }
        catch (CultureNotFoundException)
        {
            return null;
        }
    }
}
