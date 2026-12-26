using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class NativeRdfLists
{
    public static CompiledGraphicsExport Attach(
        CompiledGraphicsExport export,
        RdfDeviceIdentity device,
        RdfReadResult read,
        CancellationToken cancellationToken
    )
    {
        if (read.Snapshot?.Lists is not { } lists)
            throw new InvalidDataException(
                "The selected compile's resource lists could not be read."
            );

        var diagnostics = read
            .Diagnostics.Select(issue => new VciDiagnostic(
                issue.Code,
                ResourceListsIndex.RelativePath,
                issue.Message
            ))
            .ToList();
        // A list row needs an exact ID and a key the viewer can safely resolve.
        var graphics = export.Index.ResolveKeys().ToDictionary(pair => pair.Value.Id, pair => pair.Key);
        var text = Map(RdfListKind.Text);
        var graphic = Map(RdfListKind.Graphic);
        return export with
        {
            Lists = new(text.Definitions, graphic.Definitions)
            {
                BlockedTextIds = text.BlockedIds,
                BlockedGraphicIds = graphic.BlockedIds,
            },
            ListDiagnostics = diagnostics,
            Report = export.Report with
            {
                Lists = new(text.Definitions.Count, graphic.Definitions.Count, diagnostics.Count),
            },
        };

        (IReadOnlyDictionary<string, CompiledListDefinition> Definitions, int[]? BlockedIds) Map(
            RdfListKind kind
        )
        {
            var groups = lists
                .Where(list => list.Kind == kind)
                .ToLookup(list => (Collection: list.ObjectId, list.Id));
            var defects = read
                .Diagnostics.Where(issue =>
                    issue.Severity == RdfDiagnosticSeverity.Error
                    && (
                        issue.ListKind == kind
                        || issue.ListKind is null
                            && issue.CatalogId
                                == (
                                    kind == RdfListKind.Text
                                        ? RdfListLibrary.TextCatalog
                                        : RdfListLibrary.GraphicCatalog
                                )
                    )
                )
                .ToArray();
            var unverifiedAliases = defects.Any(issue =>
                issue.CollectionId is null || issue.RecordId is null
            );
            var unavailable = defects
                .Where(issue => issue.CollectionId.HasValue && issue.RecordId.HasValue)
                .Select(issue => (Collection: issue.CollectionId!.Value, Id: issue.RecordId!.Value))
                .ToHashSet();
            var identities = groups
                .Select(group => group.Key)
                .Concat(unavailable)
                .Distinct()
                .ToArray();
            var elementIds = identities.ToLookup(key => key.Id);
            var names = identities
                .SelectMany(key =>
                    groups[key]
                        .Select(list => list.Name)
                        .Append(device.ElementNames.GetValueOrDefault(key))
                        .OfType<string>()
                        .Where(name => !string.IsNullOrWhiteSpace(name))
                        .Distinct(StringComparer.Ordinal)
                        .Select(name => (name, key))
                )
                .ToLookup(pair => pair.name, pair => pair.key, StringComparer.Ordinal);
            var namedKeys = names
                .SelectMany(group => group.Select(key => (key, group.Key)))
                .ToLookup(pair => pair.key, pair => pair.Key);
            var definitions = new SortedDictionary<string, CompiledListDefinition>(
                StringComparer.Ordinal
            );
            var blockedIds = elementIds
                .Where(group => unverifiedAliases || group.Count() > 1)
                .Select(group => group.Key)
                .ToHashSet();
            foreach (var group in groups)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (group.Count() != 1)
                {
                    Warn("list-id-duplicate", group.Key, "occurs more than once");
                    continue;
                }
                if (unavailable.Contains(group.Key))
                    continue;

                var list = group.Single();
                var entries = list.Entries.Select(entry => MapEntry(kind, entry)).ToArray();
                var fallback = list.Default is { } row ? MapEntry(kind, row) : null;
                if (
                    entries.Any(entry => entry is null)
                    || (list.Default is not null && fallback is null)
                )
                {
                    Warn(
                        "list-resource-unavailable",
                        group.Key,
                        "has an unavailable entry or default"
                    );
                    continue;
                }
                var proposed = namedKeys[group.Key].ToArray();
                var key =
                    !unverifiedAliases && elementIds[list.Id].Count() == 1
                        ? FormattableString.Invariant($"list-{list.Id}")
                        : FormattableString.Invariant($"list-{list.ObjectId}-{list.Id}");
                if (
                    !unverifiedAliases
                    && proposed.Length == 1
                    && names[proposed[0]].Count() == 1
                    && (!IsNumericReference(proposed[0]) || proposed[0] == key)
                )
                {
                    key = proposed[0];
                }
                else if (!unverifiedAliases && proposed.Length != 0)
                {
                    Warn("list-name-ambiguous", group.Key, "has an ambiguous name");
                }
                definitions.Add(
                    key,
                    RdfResourceMapper.List(
                        list with
                        {
                            Entries = entries.OfType<RdfListEntry>().ToArray(),
                            Default = fallback,
                        },
                        cancellationToken
                    )
                );
            }
            return (definitions, blockedIds.Count == 0 ? null : blockedIds.Order().ToArray());
        }

        RdfListEntry? MapEntry(RdfListKind kind, RdfListEntry entry)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (kind == RdfListKind.Text)
                return entry.Text is { Count: > 0 } ? entry : null;
            if (
                entry.GraphicId is { } id
                && entry.GraphicCollectionId == device.GraphicCollectionId
                && graphics.TryGetValue(id, out var graphicKey)
            )
                return entry with { Graphic = graphicKey };
            return null;
        }

        void Warn(string code, (int Collection, int Id) id, string message) =>
            diagnostics.Add(
                new(
                    code,
                    ResourceListsIndex.RelativePath,
                    FormattableString.Invariant($"Compiled list {id.Collection}:{id.Id} {message}.")
                )
            );
    }

    private static bool IsNumericReference(string name)
    {
        const string prefix = "@Default.";
        if (name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return true;
        if (name.StartsWith("list-", StringComparison.Ordinal))
            return name[5..].Split('-') is { Length: 1 or 2 } parts
                && parts.All(part => part.Length > 0 && part.All(char.IsAsciiDigit));
        return name.Length > 0 && name.All(char.IsAsciiDigit);
    }
}
