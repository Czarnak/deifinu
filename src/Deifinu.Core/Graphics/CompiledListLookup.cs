using System.Globalization;
using System.Text.RegularExpressions;

namespace Deifinu.Core.Graphics;

internal enum CompiledListKind
{
    Text,
    Graphic,
}

internal sealed class CompiledListLookup(CompiledListIndex? index)
{
    private const string DefaultPrefix = "@Default.";
    private static readonly Regex Alias = new(
        @"\A(?:list-(?:([0-9]+)-)?)?([0-9]+)\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );
    private readonly ListAliases _text = new(index?.TextLists, index?.BlockedTextIds);
    private readonly ListAliases _graphic = new(index?.GraphicLists, index?.BlockedGraphicIds);

    public (string Name, CompiledListDefinition Definition)? Find(
        CompiledListKind kind,
        string reference
    )
    {
        var lists = ForKind(kind);
        var name = reference.StartsWith(DefaultPrefix, StringComparison.OrdinalIgnoreCase)
            ? reference[DefaultPrefix.Length..]
            : reference;
        var match = Alias.Match(name);
        var exact = lists.ByName.GetValueOrDefault(name);
        if (!match.Success)
        {
            return exact is null ? null : lists.Unambiguous(name, exact);
        }

        var parsedId = Parse(match.Groups[2].Value);
        var objectPart = match.Groups[1];
        var objectId = objectPart.Success ? Parse(objectPart.Value) : null;
        if (parsedId is null || (objectPart.Success && objectId is null))
        {
            return exact is null ? null : lists.Unambiguous(name, exact);
        }
        if (objectId is null && lists.BlockedIds.Contains(parsedId.Value))
        {
            return null;
        }
        var matches = objectId is { } qualified
            ? lists.ByObject[(qualified, parsedId.Value)]
            : lists.ById[parsedId.Value];
        return exact is null ? lists.Unique(matches)
            : matches.Take(2).Any(matchEntry => matchEntry.Key != name) ? null
            : lists.Unambiguous(name, exact);
    }

    public (string Name, CompiledListDefinition Definition)? Find(
        CompiledListKind kind,
        int elementId
    ) => elementId < 0 ? null : ForKind(kind).Find(elementId);

    public (string Name, CompiledListDefinition Definition)? Find(
        CompiledListKind kind,
        int objectId,
        int elementId
    ) => objectId < 0 || elementId < 0 ? null : ForKind(kind).Find(objectId, elementId);

    private ListAliases ForKind(CompiledListKind kind) =>
        kind == CompiledListKind.Graphic ? _graphic : _text;

    private static int? Parse(string value) =>
        int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var number)
            ? number
            : null;

    private sealed class ListAliases
    {
        public ListAliases(
            IReadOnlyDictionary<string, CompiledListDefinition>? lists,
            IReadOnlyList<int>? blockedIds
        )
        {
            ByName = lists is null
                ? new(StringComparer.Ordinal)
                : new(lists, StringComparer.Ordinal);
            ById = ByName.ToLookup(entry => entry.Value.Id);
            ByObject = ByName.ToLookup(entry => (entry.Value.ObjectId, entry.Value.Id));
            BlockedIds = blockedIds?.ToHashSet() ?? [];
        }

        public Dictionary<string, CompiledListDefinition> ByName { get; }
        public ILookup<int, KeyValuePair<string, CompiledListDefinition>> ById { get; }
        public ILookup<(int, int), KeyValuePair<string, CompiledListDefinition>> ByObject { get; }
        public HashSet<int> BlockedIds { get; }

        public (string Name, CompiledListDefinition Definition)? Find(int id) =>
            BlockedIds.Contains(id) ? null : Unique(ById[id]);

        public (string Name, CompiledListDefinition Definition)? Find(int objectId, int id) =>
            Unique(ByObject[(objectId, id)]);

        public (string Name, CompiledListDefinition Definition)? Unique(
            IEnumerable<KeyValuePair<string, CompiledListDefinition>> matches
        )
        {
            using var iterator = matches.GetEnumerator();
            if (!iterator.MoveNext())
            {
                return null;
            }
            var entry = iterator.Current;
            return iterator.MoveNext() ? null : Unambiguous(entry.Key, entry.Value);
        }

        public (string Name, CompiledListDefinition Definition)? Unambiguous(
            string name,
            CompiledListDefinition definition
        ) =>
            ByObject[(definition.ObjectId, definition.Id)].Skip(1).Any()
                ? null
                : (name, definition);
    }
}
