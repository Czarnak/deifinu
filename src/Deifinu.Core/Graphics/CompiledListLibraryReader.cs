using System.Globalization;
using System.Xml;
using System.Xml.Linq;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Graphics;

internal sealed record CompiledListsExport(
    CompiledListIndex? Index,
    IReadOnlyList<VciDiagnostic> Diagnostics
);

internal sealed class CompiledListLibraryReader(Rdf2XmlDecoder decoder)
{
    private static readonly XNamespace Rdf = "http://www.siemens.com/rdf";
    private static readonly XNamespace Xsi = "http://www.w3.org/2001/XMLSchema-instance";
    private const string TextPath = "general/textListLibrary.rdf";
    private const string GraphicPath = "graphics/graphicListLibrary.rdf";
    private readonly List<VciDiagnostic> _diagnostics = [];

    public async Task<CompiledListsExport> ReadAsync(
        CompiledHmiDevice device,
        IReadOnlyDictionary<int, string> graphicNames,
        IReadOnlySet<int> availableImages,
        CancellationToken cancellationToken
    )
    {
        var textLists = await ReadListsAsync(device, TextPath, "TextList", cancellationToken)
            .ConfigureAwait(false);
        var graphicLists = await ReadListsAsync(
                device,
                GraphicPath,
                "GraphicList",
                cancellationToken
            )
            .ConfigureAwait(false);
        var textCollections = textLists.Select(list => list.ResourceCollection).ToHashSet();
        var texts = await ReadTextsAsync(device.SavedDirectory, textCollections, cancellationToken)
            .ConfigureAwait(false);
        var missingImages = new HashSet<int>();
        var missingTexts = new HashSet<(int, int)>();

        var textDefinitions = BuildDefinitions(device, textLists, TextPath, (collection, slot) =>
        {
            if (texts.TryGetValue((collection, slot.ResourceId), out var text))
            {
                return new(slot.Value, slot.From, slot.To, text, null);
            }
            if (missingTexts.Add((collection, slot.ResourceId)))
            {
                Warn(
                    "list-text-missing",
                    TextPath,
                    $"No translation was found for text reference {collection}:{slot.ResourceId}."
                );
            }
            return null;
        });
        var graphicDefinitions = BuildDefinitions(
            device,
            graphicLists,
            GraphicPath,
            (collection, slot) =>
            {
                if (collection != device.GraphicCollectionId)
                {
                    Warn(
                        "list-image-collection",
                        GraphicPath,
                        $"Image collection {collection} is unsupported."
                    );
                    return null;
                }
                if (
                    !availableImages.Contains(slot.ResourceId) && missingImages.Add(slot.ResourceId)
                )
                {
                    Warn(
                        "list-image-missing",
                        GraphicPath,
                        $"Graphic reference {slot.ResourceId} has no readable image."
                    );
                }
                var name = graphicNames.GetValueOrDefault(slot.ResourceId)
                    ?? FormattableString.Invariant($"graphic-{slot.ResourceId}");
                return new(slot.Value, slot.From, slot.To, null, name);
            }
        );
        var index =
            textDefinitions.Count > 0 || graphicDefinitions.Count > 0
                ? new CompiledListIndex(textDefinitions, graphicDefinitions)
                : null;
        return new(index, _diagnostics);
    }

    private async Task<IReadOnlyList<ListData>> ReadListsAsync(
        CompiledHmiDevice device,
        string path,
        string dataType,
        CancellationToken cancellationToken
    )
    {
        var xml = await ReadFileAsync(device.SavedDirectory, path, cancellationToken)
            .ConfigureAwait(false);
        if (xml is null)
        {
            return [];
        }

        var lists = new List<ListData>();
        foreach (
            var data in xml.Descendants(Rdf + "data")
                .Where(node => (string?)node.Attribute(Xsi + "type") == dataType)
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            var container = data.Parent!;
            if (
                ParseId((string?)container.Parent?.Attribute("instanceID")) is not { } collection
                || ParseId(Child(data, "elementId")) is not { } id
                || ParseId(Child(data, "refObjectId")) is not { } resourceCollection
            )
            {
                Warn(
                    "list-id-invalid",
                    path,
                    "A compiled list is missing its collection, list, or resource ID."
                );
                continue;
            }
            var mode = ParseId(Child(data, "rangeType")) switch
            {
                0 => "value",
                1 when dataType == "TextList" => "bit-number",
                2 when dataType == "TextList" => "bit",
                _ => null,
            };
            if (mode is null)
            {
                Warn(
                    "list-mode-unsupported",
                    path,
                    $"List {collection}:{id} uses an unsupported compiled mode."
                );
                continue;
            }

            var slots = new List<Slot>();
            Slot? fallback = null;
            foreach (var entry in data.Elements(Rdf + "entry"))
            {
                if (ReadSlot(entry) is not { } slot)
                {
                    Warn(
                        "list-entry-invalid",
                        path,
                        $"List {collection}:{id} contains an unsupported or malformed entry."
                    );
                    continue;
                }
                if (slot.Value is null && slot.From is null)
                {
                    if (fallback is null)
                    {
                        fallback = slot;
                    }
                    else
                    {
                        Warn(
                            "list-default-duplicate",
                            path,
                            $"List {collection}:{id} contains multiple defaults. The first is used."
                        );
                    }
                }
                else
                {
                    slots.Add(slot);
                }
            }
            lists.Add(
                new(collection, id, resourceCollection, Child(data, "name"), mode, slots, fallback)
            );
        }
        return lists;
    }

    private static Slot? ReadSlot(XElement entry)
    {
        if (ParseId(Child(entry, "refElementID")) is not { } resourceId)
        {
            return null;
        }
        return ParseId(Child(entry, "flags")) switch
        {
            0 when ParseNumber(Child(entry, "value")) is { } value => new(
                resourceId,
                value,
                null,
                null
            ),
            1
                when ParseNumber(Child(entry, "valueRange1")) is { } from
                    && ParseNumber(Child(entry, "valueRange2")) is { } to
                    && from <= to => new(resourceId, null, from, to),
            128 => new(resourceId, null, null, null),
            _ => null,
        };
    }

    private async Task<Dictionary<(int, int), SortedDictionary<string, string>>> ReadTextsAsync(
        string saved,
        IReadOnlySet<int> collections,
        CancellationToken cancellationToken
    )
    {
        var texts = new Dictionary<(int, int), SortedDictionary<string, string>>();
        if (collections.Count == 0)
        {
            return texts;
        }
        const string prefix = "textLibrary_";
        foreach (
            var file in Directory
                .EnumerateFiles(Path.Combine(saved, "general"), prefix + "*.rdf")
                .Order(StringComparer.Ordinal)
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            var stem = Path.GetFileNameWithoutExtension(file);
            var ids = stem.AsSpan(prefix.Length);
            var separator = ids.IndexOf('_');
            if (
                separator <= 0
                || ParseId(ids[..separator].ToString()) is not { } collection
                || !collections.Contains(collection)
                || ParseId(ids[(separator + 1)..].ToString()) is not { } lcid
                || Culture(lcid) is not { Length: > 0 } language
            )
            {
                continue;
            }
            var relativePath = "general/" + Path.GetFileName(file);
            var xml = await ReadFileAsync(saved, relativePath, cancellationToken)
                .ConfigureAwait(false);
            if (xml is null)
            {
                continue;
            }
            foreach (
                var data in xml.Descendants(Rdf + "data")
                    .Where(node =>
                        (string?)node.Attribute(Xsi + "type") == "TextResourceLibraryEntry"
                    )
            )
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (
                    ParseId(Child(data, "elementID")) is not { } id
                    || Child(data, "text") is not { } text
                )
                {
                    continue;
                }
                var key = (collection, id);
                if (!texts.TryGetValue(key, out var translations))
                {
                    texts.Add(key, translations = new(StringComparer.Ordinal));
                }
                if (!translations.TryAdd(language, text) && translations[language] != text)
                {
                    Warn(
                        "list-text-duplicate",
                        relativePath,
                        $"Conflicting translations were found for text reference {collection}:{id}."
                    );
                }
            }
        }
        return texts;
    }

    private IReadOnlyDictionary<string, CompiledListDefinition> BuildDefinitions(
        CompiledHmiDevice device,
        IReadOnlyList<ListData> lists,
        string path,
        Func<int, Slot, CompiledListEntry?> resolve
    )
    {
        var definitions = new SortedDictionary<string, CompiledListDefinition>(
            StringComparer.Ordinal
        );
        var nameMap = device.ElementNames.ToLookup(
            entry => (entry.ObjectId, entry.ElementId),
            entry => entry.Name
        );
        var byId = lists.ToLookup(list => (list.Collection, list.Id));
        var elementCounts = byId.Select(group => group.Key).ToLookup(key => key.Id);
        var candidates =
            new List<(
                ListData List,
                string? Name,
                string Fallback,
                CompiledListDefinition Definition
            )>();
        foreach (var matches in byId)
        {
            if (matches.Count() != 1)
            {
                Warn(
                    "list-id-duplicate",
                    path,
                    $"List {matches.Key.Collection}:{matches.Key.Id} occurs more than once."
                );
                continue;
            }
            var list = matches.First();
            var names = nameMap[(list.Collection, list.Id)]
                .Append(list.Name)
                .OfType<string>()
                .Where(name => !string.IsNullOrWhiteSpace(name))
                .Distinct(StringComparer.Ordinal)
                .ToArray();
            if (names.Length > 1)
            {
                Warn(
                    "list-name-conflict",
                    path,
                    $"List {list.Collection}:{list.Id} has conflicting compiled names."
                );
            }
            var fallback =
                elementCounts[list.Id].Count() == 1
                    ? FormattableString.Invariant($"list-{list.Id}")
                    : FormattableString.Invariant($"list-{list.Collection}-{list.Id}");
            var entries = list
                .Entries.Select(slot => resolve(list.ResourceCollection, slot))
                .OfType<CompiledListEntry>()
                .ToArray();
            var defaultEntry = list.Default is { } slot
                ? resolve(list.ResourceCollection, slot)
                : null;
            candidates.Add(
                (
                    list,
                    names.Length == 1 ? names[0] : null,
                    fallback,
                    new(list.Collection, list.Id, entries, defaultEntry, list.Mode)
                )
            );
        }

        var namesByKey = candidates.ToLookup(candidate => candidate.Name, StringComparer.Ordinal);
        var fallbackKeys = candidates.ToDictionary(
            candidate => candidate.Fallback,
            candidate => candidate.List,
            StringComparer.Ordinal
        );
        foreach (var (list, proposed, fallback, definition) in candidates)
        {
            var name = fallback;
            if (proposed is not null)
            {
                if (
                    namesByKey[proposed].Count() == 1
                    && (!fallbackKeys.TryGetValue(proposed, out var owner) || owner == list)
                )
                {
                    name = proposed;
                }
                else
                {
                    Warn(
                        "list-name-ambiguous",
                        path,
                        $"List {list.Collection}:{list.Id} has an ambiguous name."
                    );
                }
            }
            definitions.Add(name, definition);
        }
        return definitions;
    }

    private async Task<XDocument?> ReadFileAsync(
        string saved,
        string relativePath,
        CancellationToken cancellationToken
    )
    {
        var path = Path.Combine(saved, relativePath);
        if (!File.Exists(path))
        {
            return null;
        }
        try
        {
            using var decoded = await decoder
                .DecodeAsync(path, cancellationToken)
                .ConfigureAwait(false);
            using var stream = decoded.OpenRead();
            using var reader = XmlReader.Create(
                stream,
                new XmlReaderSettings
                {
                    DtdProcessing = DtdProcessing.Prohibit,
                    XmlResolver = null,
                    MaxCharactersInDocument = 32 * 1024 * 1024,
                }
            );
            var xml = XDocument.Load(reader, LoadOptions.PreserveWhitespace);
            if (xml.Root?.Name != Rdf + "RDF")
            {
                throw new InvalidDataException(
                    "RDF2XML output is missing the Siemens RDF root element."
                );
            }
            return xml;
        }
        catch (Exception exception)
            when (exception
                    is IOException
                        or InvalidDataException
                        or XmlException
                        or TimeoutException
                        or UnauthorizedAccessException
            )
        {
            Warn(
                "list-library-unreadable",
                relativePath,
                "The compiled list or translation library could not be decoded."
            );
            return null;
        }
    }

    private void Warn(string code, string path, string message) =>
        _diagnostics.Add(new(code, path, message));

    private static string? Child(XElement element, string name) =>
        (string?)element.Element(Rdf + name);

    private static int? ParseId(string? value) =>
        int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
        && parsed >= 0
            ? parsed
            : null;

    private static double? ParseNumber(string? value) =>
        double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)
        && double.IsFinite(parsed)
            ? parsed
            : null;

    private static string? Culture(int lcid)
    {
        try
        {
            return CultureInfo.GetCultureInfo(lcid).Name;
        }
        catch (CultureNotFoundException)
        {
            return null;
        }
    }

    private sealed record Slot(int ResourceId, double? Value, double? From, double? To);

    private sealed record ListData(
        int Collection,
        int Id,
        int ResourceCollection,
        string? Name,
        string Mode,
        IReadOnlyList<Slot> Entries,
        Slot? Default
    );
}
